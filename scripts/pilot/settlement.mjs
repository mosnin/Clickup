// Local read model. The durable release and a rejected confirmation are
// independent facts. This projection has no dispatcher or budget writer.
import assert from "node:assert/strict";

export function checkCancellationReplay(effect, decision) {
  assert.equal(effect.state, "absent");
  assert.equal(effect.invalidatedSequence, effect.sequence);
  assert.equal(effect.decisionId, decision._id);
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
  for (const key of Object.keys(identity))
    assert.throws(
      () => reduce(empty, { ...conflict, [key]: null }),
      /Unrelated receipt/,
    );
  assert.throws(
    () => reduce({ release, conflict }, { ...release, releasedAt: null }),
    /Changed release/,
  );
  return { orders: orders.length, histories };
}
