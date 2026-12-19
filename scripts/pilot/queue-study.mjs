import assert from "node:assert/strict";
import { select } from "./queue.mjs";

const ledger = (items) => ({ head: "base", observedHead: "base", items });
const item = (id, needs = []) => ({
  id,
  needs,
  gate: "verify " + id,
  input: "fixture",
  state: "ready",
});
const standard = [
  item("A"),
  item("B"),
  item("C", ["A"]),
  item("D", ["B"]),
  item("E", ["C", "D"]),
  item("F"),
];
const base = ledger(standard);
assert.equal(select({ ...base, leaseUntil: 101 }, 100).state, "busy");
assert.equal(select({ ...base, leaseUntil: 100 }, 100).state, "claim");
assert.equal(select({ ...base, observedHead: "new" }).state, "reconcile");
assert.equal(select({ ...base, stagnant: 2 }).state, "change_experiment");
assert.equal(
  select(ledger([{ ...item("A"), state: "done" }])).state,
  "reconcile",
);
assert.equal(
  select(ledger([item("A", ["B"]), item("B", ["A"])])).state,
  "escalate",
);
assert.throws(() => select(ledger([item("A"), item("A")])));
const blocked = { ...item("A"), state: "blocked", blockedInput: "fixture" };
assert.equal(select(ledger([blocked])).state, "escalate");
assert.deepEqual(select(ledger([{ ...blocked, input: "new evidence" }])).ids, [
  "A",
]);

// Every subset of six or eight tasks may be blocked, each graph is replayed in all
// queue rotations. Compare two policies with the same three slots per wake.
// A failed slot represents two distinct unsuccessful approaches. No external
// facts change. A task with a blocked predecessor is unreachable.
for (const rows of [standard, [...standard, item("G"), item("H")]]) {
  let cases = 0,
    reachable = 0;
  const totals = {
    repeat: { done: 0, waste: 0 },
    ledger: { done: 0, waste: 0 },
  };
  for (let mask = 0; mask < 2 ** rows.length; mask++)
    for (let shift = 0; shift < rows.length; shift++) {
      cases++;
      const unavailable = new Set(
        rows.filter((_, i) => mask & (1 << i)).map((r) => r.id),
      );
      function canFinish(task) {
        return (
          !unavailable.has(task.id) &&
          task.needs.every((id) => canFinish(rows.find((t) => t.id === id)))
        );
      }
      const target = rows
        .filter(canFinish)
        .map((t) => t.id)
        .sort();
      reachable += target.length;
      for (const mode of ["repeat", "ledger"]) {
        const items = structuredClone(
          rows.slice(shift).concat(rows.slice(0, shift)),
        );
        const seen = new Set(),
          done = new Set();
        for (let wake = 0; wake < 6; wake++) {
          const ids =
            mode === "repeat"
              ? items
                  .filter(
                    (t) =>
                      !done.has(t.id) && t.needs.every((id) => done.has(id)),
                  )
                  .slice(0, 3)
                  .map((t) => t.id)
              : select(ledger(items)).ids;
          if (!ids.length) break;
          assert.ok(ids.length <= 3);
          for (const id of ids) {
            const t = items.find((t) => t.id === id);
            assert.ok(t.needs.every((dep) => done.has(dep)));
            if (unavailable.has(id)) {
              if (seen.has(id)) totals[mode].waste++;
              seen.add(id);
              Object.assign(t, { state: "blocked", blockedInput: t.input });
            } else {
              done.add(id);
              Object.assign(t, {
                state: "done",
                proof: "test report",
                result: "pass",
                verifiedInput: t.input,
              });
            }
          }
        }
        totals[mode].done += done.size;
        if (mode === "ledger") assert.deepEqual([...done].sort(), target);
      }
    }
  assert.equal(totals.ledger.waste, 0);
  console.log(
    JSON.stringify({
      stage: "scheduler",
      items: rows.length,
      cases,
      reachable,
      totals,
    }),
  );
}
