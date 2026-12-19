// Fault injection for a disposable local sender. Stop it after the reservation
// commits but before it receives permission to deliver to the receiver.
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { renameSync } from "node:fs";
import { join } from "node:path";
import { receiver } from "./fence.mjs";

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

async function crashObserver(path, ticket, readOnly) {
  const worker = fork(new URL("./fence.mjs", import.meta.url), ["--observer"], {
    env: { NODE_ENV: "test" },
    execArgv: [],
    timeout: 15000,
  });
  const exit = once(worker, "exit");
  try {
    const committed = once(worker, "message", {
      signal: AbortSignal.timeout(10000),
    });
    worker.send({ path, ticket, readOnly });
    assert.deepEqual((await committed)[0], {
      changes: readOnly ? 0 : 1,
      writes: 0,
      verdict: "absent",
    });
  } finally {
    worker.kill("SIGKILL");
    assert.equal((await exit)[1], "SIGKILL");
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
  await crashObserver(path, ticket, false);
  await restart();
  assert.deepEqual(await balance(), [800]);
  assert.ok((await facts()).decisions.every((d) => d.releasedAt === undefined));
  // The observer committed, but the next reader cannot reach the store.
  const offline = path + ".offline";
  renameSync(path, offline);
  try {
    assert.throws(
      () => receiver(path, ticket),
      /unable to open database file/i,
    );
    await client().mutation("executionRecovery:sweep", { workspaceId });
    await assert.rejects(begin(), /Stale execution attempt/);
    const snapshot = await facts();
    assert.equal(snapshot.effects.length, 1);
    assert.equal(snapshot.effects[0].sequence, sequence);
    assert.ok(snapshot.decisions.every((d) => d.releasedAt === undefined));
    assert.deepEqual(await balance(), [800]);
  } finally {
    renameSync(offline, path);
  }
  const restoredAt = performance.now();
  // The reader saw durable absence but died before submitting it to Operate.
  await crashObserver(path, ticket, true);
  const readAt = performance.now();
  await restart();
  const pending = await facts();
  assert.equal(pending.effects.length, 1);
  assert.equal(pending.effects[0].sequence, sequence);
  assert.ok(pending.decisions.every((d) => d.releasedAt === undefined));
  const heldAfterRead = await balance();
  assert.deepEqual(heldAfterRead, [800]);
  await assert.rejects(begin(), /Stale execution attempt/);
  const fence = receiver(path, ticket);
  assert.deepEqual(fence, { changes: 0, writes: 0, verdict: "absent" });
  const proofAt = performance.now();
  const delayed = receiver(path, ticket, "confirmed");
  assert.deepEqual(delayed, { changes: 0, writes: 0, verdict: "absent" });
  const observe = () => {
    const proof = receiver(path, ticket);
    assert.equal(proof.verdict, "absent");
    return client().mutation("executionEffects:observe", {
      ...ticket,
      verdict: proof.verdict,
      invalidatedSequence: sequence,
      reference: "local/fence/1",
    });
  };
  const results = await Promise.all([observe(), observe()]);
  assert.deepEqual(results.map((r) => r.replayed).sort(), [false, true]);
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
      observerKilled: true,
      readerKilled: true,
      heldAfterReadMinor: heldAfterRead[0],
      recoveryToRecheckMs: Math.round(proofAt - readAt),
      failedLookups: 1,
      retryDenied: true,
      restoredToSettlementMs: Math.round(settledAt - restoredAt),
      contenders: results.length,
      replays: results.filter((r) => r.replayed).length,
      replayed: true,
      unknownMs: Math.round(proofAt - unknownAt),
      reconcileMs: Math.round(settledAt - proofAt),
    }),
  );
}
