import { matchWave } from "../../convex/allocation.ts";
import assert from "node:assert/strict";

// Count each graph once in arrival order. For three workers also replay the
// six orders separately so the denominators match the planning study.
function permutations(xs) {
  return xs.length
    ? xs.flatMap((x) =>
        permutations(xs.filter((y) => y !== x)).map((t) => [x, ...t]),
      )
    : [[]];
}
function greedy(rows) {
  const taken = new Set();
  for (const { options } of rows) {
    const worker = options.find((a) => !taken.has(a));
    if (worker) taken.add(worker);
  }
  return taken.size;
}
for (const n of [3, 4]) {
  const workers = Array.from({ length: n }, (_, i) => String(i));
  const orders = n === 3 ? permutations(workers) : [workers];
  const oracle = permutations(workers);
  const caps = new Map(workers.map((w) => [w, 1]));
  const gaps = { ordered: 0, scarce: 0, matching: 0 };
  let total = 0;
  for (let mask = 0; mask < 2 ** (n * n); mask++) {
    const rows = workers.map((taskRef, i) => ({
      taskRef,
      options: workers.filter((_, j) => mask & (1 << (n * i + j))),
    }));
    // Any partial one slot matching extends to a permutation when unmatched
    // pairs score zero. Independent of the augmenting path implementation.
    const optimal = Math.max(
      ...oracle.map((p) =>
        p.reduce((s, a, i) => s + Number(rows[i].options.includes(a)), 0),
      ),
    );
    for (const order of orders) {
      total++;
      const tasks = order.map((i) => rows[i]);
      const pairs = matchWave(tasks, caps, n);
      const choices = pairs.map((p) => p.agentId);
      assert.equal(new Set(choices).size, pairs.length);
      assert.equal(new Set(pairs.map((p) => p.taskRef)).size, pairs.length);
      assert.ok(
        pairs.every((p) => rows[p.taskRef].options.includes(p.agentId)),
      );
      gaps.ordered += Number(greedy(tasks) < optimal);
      gaps.scarce += Number(
        greedy([...tasks].sort((a, b) => a.options.length - b.options.length)) <
          optimal,
      );
      gaps.matching += Number(pairs.length !== optimal);
    }
  }
  console.log(JSON.stringify({ workers: n, total, gaps }));
  assert.equal(gaps.matching, 0);
}
