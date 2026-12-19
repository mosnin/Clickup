// Fault injection for a disposable local sender. Stop it after the reservation
// commits but before it receives permission to deliver to the receiver.
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { renameSync } from "node:fs";
import { join } from "node:path";
import { receiver } from "./fence.mjs";
import { checkCancellationReplay } from "./settlement.mjs";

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

// The parent owns the local RPC. Drop its reply after commit by killing
// the waiting recovery worker before passing back the acknowledgement.
async function loseAcknowledgement(ticket, path, submit) {
  const worker = fork(
    new URL("../../tests/support/recovery-worker.mjs", import.meta.url),
    ["recover"],
    { env: { NODE_ENV: "test" }, execArgv: [], timeout: 15000 },
  );
  const exit = once(worker, "exit");
  const next = async () =>
    (await once(worker, "message", { signal: AbortSignal.timeout(10000) }))[0];
  try {
    assert.equal((await next()).op, "sweep");
    const lookup = next();
    worker.send({ value: [ticket] });
    assert.deepEqual(await lookup, { op: "lookup", payload: ticket });
    const proof = receiver(path, ticket);
    assert.equal(proof.verdict, "absent");
    const observation = next();
    worker.send({ value: { verdict: proof.verdict } });
    const { op, payload } = await observation;
    assert.equal(op, "observe");
    assert.deepEqual(payload, { ...ticket, verdict: "absent" });
    assert.equal((await submit(payload)).replayed, false);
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
  const race = process.argv.includes("--race-confirmation");
  const conflict = race || process.argv.includes("--conflicting-confirmation");
  const lostAck = process.argv.includes("--lose-settlement-ack");
  if (conflict && !lostAck)
    throw Error("Conflict test requires --lose-settlement-ack");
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
  const submit = (observation) =>
    client().mutation("executionEffects:observe", {
      ...observation,
      invalidatedSequence: sequence,
      reference: "local/fence/1",
    });
  const observe = () => {
    const proof = receiver(path, ticket);
    assert.equal(proof.verdict, "absent");
    return submit({ ...ticket, verdict: proof.verdict });
  };
  const checkSettlement = async () => {
    const snapshot = await facts();
    assert.deepEqual(
      snapshot.spend.map((x) => x.minor),
      [0],
    );
    const releases = snapshot.decisions.filter(
      (d) => d.releasedAt !== undefined,
    );
    assert.equal(releases.length, 1);
    assert.equal(snapshot.effects.length, 1);
    assert.equal(snapshot.effects[0].sequence, sequence);
    assert.deepEqual(receiver(path, ticket), fence);
    return releases[0];
  };
  if (lostAck) await loseAcknowledgement(ticket, path, submit);
  const committedAt = performance.now();
  if (lostAck) await restart();
  const beforeRetry = lostAck ? await checkSettlement() : null;
  if (conflict) {
    // Same identity and reference. A confirmation must omit invalidation
    // so this reaches the terminal receipt check, not argument validation.
    const before = await facts();
    assert.equal(before.effects[0].state, "absent");
    assert.equal(before.effects[0].invalidatedSequence, sequence);
    const confirm = () =>
      client().mutation("executionEffects:observe", {
        ...ticket,
        reference: "local/fence/1",
        verdict: "confirmed",
      });
    if (race) {
      // Each mutation opens its own client. Inspect both outcomes before
      // restarting, then read the stored facts before any further replay.
      const [incoming, original] = await Promise.allSettled([
        confirm(),
        observe(),
      ]);
      assert.equal(incoming.status, "rejected");
      assert.match(String(incoming.reason), /Receipt conflict/);
      assert.equal(original.status, "fulfilled");
      assert.equal(original.value.replayed, true);
      await restart();
    } else {
      await assert.rejects(confirm(), /Receipt conflict/);
    }
    const replay = await checkCancellationReplay(
      before.effects[0],
      beforeRetry,
      () => assert.rejects(begin(), /Stale execution attempt/),
    );
    console.log(JSON.stringify({ stage: "settlement-replay", ...replay }));
    assert.deepEqual(await facts(), before);
    assert.deepEqual(await checkSettlement(), beforeRetry);
  }
  const results = await Promise.all([observe(), observe()]);
  assert.deepEqual(results.map((r) => r.replayed).sort(), [lostAck, true]);
  const decision = await checkSettlement();
  if (beforeRetry) assert.deepEqual(decision, beforeRetry);
  const verifiedAt = performance.now();
  const settledAt = lostAck ? committedAt : verifiedAt;
  await restart();
  assert.deepEqual(await checkSettlement(), decision);
  assert.equal((await observe()).replayed, true);
  assert.deepEqual(await checkSettlement(), decision);
  await assert.rejects(begin(), /Stale execution attempt/);
  console.log(
    JSON.stringify({
      stage: "cancel-before-send",
      writes: delayed.writes,
      lostAck,
      conflictingConfirmationRejected: conflict,
      concurrentReplayVerified: race,
      restartAndReplayMs: lostAck ? Math.round(verifiedAt - committedAt) : null,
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
