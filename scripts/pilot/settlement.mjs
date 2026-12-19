// Local read model. The durable release and a rejected confirmation are
// independent facts. This projection has no dispatcher or budget writer.
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import {
  appendFileSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  rmdirSync,
  truncateSync,
} from "node:fs";
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

function cancellation(effect, decision) {
  assert.equal(effect.state, "absent");
  assert.equal(effect.invalidatedSequence, effect.sequence);
  assert.equal(effect.decisionId, decision._id);
  assert.ok(
    Number.isSafeInteger(effect.sequence) &&
      effect.sequence > 0 &&
      decision._id,
  );
  assert.ok(
    effect._id && effect.reference && Number.isFinite(decision.releasedAt),
  );
  const identity = {
    effectId: effect._id,
    sequence: effect.sequence,
    reference: effect.reference,
    decisionId: decision._id,
  };
  const release = {
    ...identity,
    kind: "released",
    releasedAt: decision.releasedAt,
  };
  const conflict = { ...identity, kind: "rejected", verdict: "confirmed" };

  function reduce(view, event) {
    for (const key of Object.keys(identity))
      assert.equal(event[key], identity[key], "Unrelated receipt");
    if (event.kind === "released") {
      assert.equal(event.releasedAt, decision.releasedAt, "Changed release");
      return { ...view, release: event };
    }
    assert.equal(event.kind, "rejected");
    assert.equal(event.verdict, "confirmed");
    return { ...view, conflict: event };
  }

  const empty = { release: null, conflict: null };
  return { release, conflict, reduce, empty };
}

function apply(receipts, views, event) {
  const index = receipts.findIndex(
    (r) => r.release.sequence === event.sequence,
  );
  assert.ok(index >= 0, "Unknown sequence");
  views[index] = receipts[index].reduce(views[index], event);
}

function replay(path, receipts) {
  const views = receipts.map((r) => r.empty);
  // Only a newline commits a record. Leave any torn suffix intact on disk,
  // including partial UTF8 characters. Invalid complete records still fail.
  const bytes = readFileSync(path);
  const end = bytes.lastIndexOf(10) + 1;
  const complete = new TextDecoder("utf-8", { fatal: true }).decode(
    bytes.subarray(0, end),
  );
  for (const line of complete.split("\n").slice(0, -1))
    apply(receipts, views, JSON.parse(line));
  return { views, pendingBytes: bytes.length - end };
}

// The reader gets trusted identities independently from the event stream.
if (import.meta.main && process.send) {
  // Stay subscribed until the parent kills the reader at the barrier.
  process.on("message", async ({ path, identities, repair }) => {
    if (repair) {
      const { prefix, record, cut, stop } = repair;
      await repairTail(path, prefix, record, cut, record.subarray(cut), stop);
      process.send("unexpected completion");
      return;
    }
    const receipts = identities.map(
      ({ effectId, sequence, reference, decisionId, releasedAt }) =>
        cancellation(
          {
            _id: effectId,
            sequence,
            reference,
            decisionId,
            invalidatedSequence: sequence,
            state: "absent",
          },
          { _id: decisionId, releasedAt },
        ),
    );
    process.send(replay(path, receipts));
  });
}

// Only cooperating repairers in the disposable journal. A lost lock owner
// leaves the file held for inspection. Never steal the lock or dispatch.
async function repairTail(path, prefix, record, cut, suffix, stop) {
  const lock = path + ".repair";
  try {
    await mkdir(lock);
  } catch (error) {
    if (error.code === "EEXIST") return "busy";
    throw error;
  }
  try {
    const bytes = readFileSync(path);
    if (bytes.length !== prefix.length + cut) return "stale";
    if (
      !bytes.subarray(0, prefix.length).equals(prefix) ||
      !bytes.subarray(prefix.length).equals(record.subarray(0, cut)) ||
      !suffix.equals(record.subarray(cut))
    )
      return "mismatch";
    if (stop === "before") await pauseWriter(stop);
    appendFileSync(path, suffix, { flush: true });
    if (stop === "flushed") await pauseWriter(stop);
    return "repaired";
  } finally {
    rmSync(lock, { recursive: true });
  }
}

// The parent must observe this exact child's death before inspecting its
// private journal. Timeouts and lock age alone never authorize a takeover.
function pauseWriter(stage) {
  process.send(stage);
  return new Promise(() => {});
}

async function checkWriterDeath(path, prefix, record, checkRetry) {
  const cut = record.length - 1;
  const pending = Buffer.concat([prefix, record.subarray(0, cut)]);
  const complete = Buffer.concat([prefix, record]);
  const repair = () =>
    repairTail(path, prefix, record, cut, record.subarray(cut));
  for (const stop of ["before", "flushed"]) {
    truncateSync(path, prefix.length);
    appendFileSync(path, record.subarray(0, cut), { flush: true });
    const writer = fork(new URL(import.meta.url), [], {
      env: { NODE_ENV: "test" },
      execArgv: [],
      serialization: "advanced",
      timeout: 15000,
    });
    const exit = once(writer, "exit");
    try {
      const paused = once(writer, "message", {
        signal: AbortSignal.timeout(10000),
      });
      writer.send({ path, repair: { prefix, record, cut, stop } });
      assert.equal((await paused)[0], stop);
      assert.equal(await repair(), "busy");
    } finally {
      writer.kill("SIGKILL");
      assert.equal((await exit)[1], "SIGKILL");
    }
    assert.equal(await repair(), "busy");
    if (checkRetry) await checkRetry();
    // No other owner can acquire this lock in the isolated store. Only
    // release it for an exact known prefix or the fully flushed record.
    const bytes = readFileSync(path);
    assert.deepEqual(bytes, stop === "before" ? pending : complete);
    rmdirSync(path + ".repair");
    assert.equal(await repair(), bytes.equals(pending) ? "repaired" : "stale");
    assert.deepEqual(readFileSync(path), complete);
    if (checkRetry) await checkRetry();
  }
}

async function checkJournal(receipts, checkRetry) {
  const dir = mkdtempSync(join(tmpdir(), "operate-replay-"));
  const path = join(dir, "events.jsonl");
  const append = (event) =>
    appendFileSync(path, JSON.stringify(event) + "\n", { flush: true });
  const identities = receipts.map((r) => r.release);
  const expected = identities.map((release) => ({ release, conflict: null }));
  try {
    const worker = fork(new URL(import.meta.url), [], {
      env: { NODE_ENV: "test" },
      execArgv: [],
      timeout: 15000,
    });
    const exit = once(worker, "exit");
    try {
      for (const release of identities) append(release);
      const ready = once(worker, "message", {
        signal: AbortSignal.timeout(10000),
      });
      worker.send({ path, identities });
      assert.deepEqual((await ready)[0], { views: expected, pendingBytes: 0 });
    } finally {
      worker.kill("SIGKILL");
      assert.equal((await exit)[1], "SIGKILL");
    }
    const prefix = readFileSync(path);
    const delayed = receipts[0].conflict;
    const record = Buffer.from(JSON.stringify(delayed) + "\n");
    const repaired = [{ ...expected[0], conflict: delayed }, expected[1]];
    await checkWriterDeath(path, prefix, record, checkRetry);
    assert.deepEqual(replay(path, receipts), {
      views: repaired,
      pendingBytes: 0,
    });
    let retryChecks = 0;
    for (let cut = 0; cut < record.length; cut++) {
      truncateSync(path, prefix.length);
      appendFileSync(path, record.subarray(0, cut), { flush: true });
      assert.deepEqual(replay(path, receipts), {
        views: expected,
        pendingBytes: cut,
      });
      if (checkRetry) {
        await checkRetry();
        retryChecks++;
      }
      const suffix = record.subarray(cut);
      const repair = () => repairTail(path, prefix, record, cut, suffix);
      const altered = Buffer.from(suffix);
      altered[0] ^= 1;
      assert.equal(
        await repairTail(path, prefix, record, cut, altered),
        "mismatch",
      );
      const outcomes = await Promise.all([repair(), repair()]);
      assert.equal(outcomes.filter((x) => x === "repaired").length, 1);
      assert.ok(outcomes.includes("busy") || outcomes.includes("stale"));
      assert.equal(await repair(), "stale");
      assert.deepEqual(readFileSync(path), Buffer.concat([prefix, record]));
      assert.deepEqual(replay(path, receipts), {
        views: repaired,
        pendingBytes: 0,
      });
      append(delayed);
      assert.deepEqual(replay(path, receipts), {
        views: repaired,
        pendingBytes: 0,
      });
    }
    const { views: recovered } = replay(path, receipts);
    assert.throws(
      () =>
        apply(receipts, recovered, {
          ...delayed,
          sequence: identities[1].sequence,
        }),
      /Unrelated receipt/,
    );
    assert.deepEqual(recovered, repaired);
    appendFileSync(path, "{\n");
    assert.throws(() => replay(path, receipts), SyntaxError);
    return {
      journalReleases: recovered.filter((v) => v.release).length,
      reconciledCrashes: 2,
      crashRetryChecks: checkRetry ? 4 : 0,
      repairedCuts: record.length,
      singleWinnerRaces: record.length,
      retryChecks,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// One effect can be reused with the same reference after invalidation.
// Route by sequence within this effect, then validate the full identity.
function checkMixed(first) {
  const { release } = first;
  // Model a successor only in memory. No retry is authorized by this test.
  const sequence = release.sequence + 1;
  const decisionId = release.decisionId + "/fixture";
  const next = cancellation(
    {
      _id: release.effectId,
      sequence,
      invalidatedSequence: sequence,
      decisionId,
      reference: release.reference,
      state: "absent",
    },
    { _id: decisionId, releasedAt: release.releasedAt + 1 },
  );
  const receipts = [first, next];
  const expected = receipts.map(({ release, conflict }) => ({
    release,
    conflict,
  }));
  let histories = 0;
  function visit(views, pending) {
    if (!pending.length) {
      assert.deepEqual(views, expected);
      assert.throws(
        () => apply(receipts, views, { ...first.conflict, sequence }),
        /Unrelated receipt/,
      );
      assert.throws(
        () =>
          apply(receipts, views, { ...next.release, sequence: sequence + 1 }),
        /Unknown sequence/,
      );
      assert.deepEqual(views, expected);
      histories++;
      return;
    }
    for (const [i, event] of pending.entries()) {
      const restored = JSON.parse(JSON.stringify(views));
      apply(receipts, restored, event);
      apply(receipts, restored, event);
      visit(
        restored,
        pending.filter((_, j) => j !== i),
      );
    }
  }
  visit(
    receipts.map((r) => r.empty),
    receipts.flatMap((r) => [r.release, r.conflict]),
  );
  assert.equal(histories, 24);
  return { mixedHistories: histories, receipts };
}

export async function checkCancellationReplay(effect, decision, checkRetry) {
  const current = cancellation(effect, decision);
  const { release, conflict, reduce, empty } = current;
  assert.deepEqual(reduce(empty, release), { release, conflict: null });
  assert.deepEqual(reduce(empty, conflict), { release: null, conflict });
  const orders = [
    [release, conflict],
    [conflict, release],
  ];
  let histories = 0;
  for (const [first, second] of orders) {
    const restored = JSON.parse(JSON.stringify(reduce(empty, first)));
    for (const tail of [
      [second],
      [first, second, second],
      [second, first, second],
    ]) {
      assert.deepEqual(tail.reduce(reduce, restored), { release, conflict });
      histories++;
    }
  }
  for (const key of ["effectId", "sequence", "reference", "decisionId"])
    assert.throws(
      () => reduce(empty, { ...conflict, [key]: null }),
      /Unrelated receipt/,
    );
  assert.throws(
    () => reduce({ release, conflict }, { ...release, releasedAt: null }),
    /Changed release/,
  );
  const { mixedHistories, receipts } = checkMixed(current);
  return {
    orders: orders.length,
    histories,
    mixedHistories,
    ...(await checkJournal(receipts, checkRetry)),
  };
}
