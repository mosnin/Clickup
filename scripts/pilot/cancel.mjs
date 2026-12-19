// Fault injection for a disposable local sender. Stop it after the reservation
// commits but before it receives permission to deliver to the receiver.
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

async function interrupt(begin) {
  const worker = fork(
    new URL("../../tests/support/recovery-worker.mjs", import.meta.url),
    ["initial"],
    {
      env: { NODE_ENV: "test" },
      execArgv: [],
      timeout: 15000,
    },
  );
  const exit = once(worker, "exit");
  try {
    const [message] = await once(worker, "message", {
      signal: AbortSignal.timeout(10000),
    });
    assert.equal(message.op, "begin");
    const { effect, shouldSend } = await begin();
    assert.equal(shouldSend, true);
    return effect;
  } finally {
    worker.kill("SIGKILL");
    assert.equal((await exit)[1], "SIGKILL");
  }
}

// A write and an invalidation contend for the same durable receiver slot.
// A missing row alone is never proof. Reopen the store before a delayed write.
function receiver(path, ticket, verdict) {
  const db = new DatabaseSync(path);
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS outcomes (
      action TEXT, sequence INTEGER, digest TEXT, verdict TEXT,
      PRIMARY KEY (action, sequence))`);
    const { actionKey, sequence, requestDigest } = ticket;
    const { changes } = db
      .prepare("INSERT OR IGNORE INTO outcomes VALUES (?,?,?,?)")
      .run(actionKey, sequence, requestDigest, verdict);
    const row = db
      .prepare(
        "SELECT digest, verdict FROM outcomes WHERE action=? AND sequence=?",
      )
      .get(actionKey, sequence);
    assert.equal(row.digest, requestDigest);
    const writes = db
      .prepare("SELECT COUNT(*) AS n FROM outcomes WHERE verdict='confirmed'")
      .get().n;
    return { changes, writes, verdict: row.verdict };
  } finally {
    db.close();
  }
}

export async function cancelBeforeSend({
  begin,
  client,
  directory,
  facts,
  restart,
}) {
  const effect = await interrupt(begin);
  const {
    workspaceId,
    handoffId,
    generation,
    actionKey,
    requestDigest,
    receiver: name,
    sequence,
  } = effect;
  const ticket = {
    workspaceId,
    actionKey,
    requestDigest,
    receiver: name,
    sequence,
  };
  const unknownAt = performance.now();
  await client().mutation("executionRecovery:request", {
    workspaceId,
    handoffId,
    generation,
    requestId: "cancel-before-send",
    decision: "cancel",
  });
  await restart();
  const { outcomes } = await client().mutation("executionRecovery:sweep", {
    workspaceId,
  });
  assert.ok(
    outcomes.some((x) => x.handoffId === handoffId && x.reason === "cancel"),
  );
  await assert.rejects(begin(), /Stale execution attempt/);
  const balance = async () => (await facts()).spend.map((x) => x.minor);
  assert.deepEqual(await balance(), [800]);
  const path = join(directory, "cancel.db");
  const fence = receiver(path, ticket, "absent");
  assert.deepEqual(fence, { changes: 1, writes: 0, verdict: "absent" });
  const proofAt = performance.now();
  const delayed = receiver(path, ticket, "confirmed");
  assert.deepEqual(delayed, { changes: 0, writes: 0, verdict: "absent" });
  const observe = () =>
    client().mutation("executionEffects:observe", {
      ...ticket,
      verdict: fence.verdict,
      invalidatedSequence: sequence,
      reference: "local/fence/1",
    });
  assert.equal((await observe()).replayed, false);
  assert.deepEqual(await balance(), [0]);
  const settledAt = performance.now();
  await restart();
  assert.equal((await observe()).replayed, true);
  assert.deepEqual(await balance(), [0]);
  assert.equal(
    (await facts()).decisions.filter((d) => d.releasedAt !== undefined).length,
    1,
  );
  console.log(
    JSON.stringify({
      stage: "cancel-before-send",
      writes: delayed.writes,
      delayedRejected: true,
      heldMinor: 800,
      remainingMinor: 0,
      releases: 1,
      replayed: true,
      unknownMs: Math.round(proofAt - unknownAt),
      reconcileMs: Math.round(settledAt - proofAt),
    }),
  );
}
