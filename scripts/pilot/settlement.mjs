// Local read model. The durable release and a rejected confirmation are
// independent facts. This projection has no dispatcher or budget writer.
import assert from "node:assert/strict";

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
  function apply(views, event) {
    const index = receipts.findIndex(
      (r) => r.release.sequence === event.sequence,
    );
    assert.ok(index >= 0, "Unknown sequence");
    views[index] = receipts[index].reduce(views[index], event);
  }
  const expected = receipts.map(({ release, conflict }) => ({
    release,
    conflict,
  }));
  let histories = 0;
  function visit(views, pending) {
    if (!pending.length) {
      assert.deepEqual(views, expected);
      assert.throws(
        () => apply(views, { ...first.conflict, sequence }),
        /Unrelated receipt/,
      );
      assert.throws(
        () => apply(views, { ...next.release, sequence: sequence + 1 }),
        /Unknown sequence/,
      );
      assert.deepEqual(views, expected);
      histories++;
      return;
    }
    for (const [i, event] of pending.entries()) {
      const restored = JSON.parse(JSON.stringify(views));
      apply(restored, event);
      apply(restored, event);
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
  return histories;
}

export function checkCancellationReplay(effect, decision) {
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
  return {
    orders: orders.length,
    histories,
    mixedHistories: checkMixed(current),
  };
}
