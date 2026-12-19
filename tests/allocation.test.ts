import { it, expect } from "vitest";
import { matchWave } from "../convex/allocation";
import { api } from "../convex/_generated/api";
import { setup, planArgs, PLANNER_KEY } from "./support/dispatch";

const make = (matrix: number[][]) =>
  matrix.map((a, i) => ({ taskRef: String(i), options: a.map(String) }));
it("finds the fourth slot that static scarcity misses", () => {
  const rows = make([[2, 3], [0, 1, 2], [1], [0]]);
  const slots = new Map(["0", "1", "2", "3"].map((id) => [id, 1]));
  expect(matchWave(rows, slots, 4)?.map((p) => p.agentId)).toEqual([
    "3",
    "2",
    "1",
    "0",
  ]);
  expect(matchWave(rows, slots, 2)?.map((p) => p.taskRef)).toEqual(["0", "1"]);
  expect(matchWave(rows, slots, 0)).toEqual([]);
  expect(matchWave(rows, slots, -1)).toBeNull();
  expect(matchWave([...rows, rows[0]], slots, 4)).toBeNull();
  expect(matchWave(make(Array(101).fill([0])), slots, 4)).toBeNull();
});
it("reconciles multi slot matching with an independent choice enumeration", () => {
  for (let mask = 0; mask < 64; mask++) {
    const rows = make(
      [0, 1, 2].map((i) => [0, 1].filter((j) => mask & (1 << (i * 2 + j)))),
    );
    for (const cap of [0, 1, 2, 3]) {
      const pairs = matchWave(
        rows,
        new Map([
          ["0", cap],
          ["1", 1],
        ]),
        3,
      )!;
      let best = 0;
      for (const i of [-1, 0, 1, 2]) {
        if (i >= 0 && !rows[i].options.includes("1")) continue;
        const remaining = rows.filter(
          (r, j) => j !== i && r.options.includes("0"),
        );
        best = Math.max(best, Number(i >= 0) + Math.min(cap, remaining.length));
      }
      expect(pairs).toHaveLength(best);
      expect(pairs.filter((p) => p.agentId === "0").length).toBeLessThanOrEqual(
        cap,
      );
      expect(pairs.filter((p) => p.agentId === "1").length).toBeLessThanOrEqual(
        1,
      );
      expect(
        pairs.every((p) => rows[Number(p.taskRef)].options.includes(p.agentId)),
      ).toBe(true);
    }
  }
});
it("rejects both portfolio reads when planner list permissions narrow", async () => {
  const { t, spaceId, plannerId, backendId, qaId } = await setup();
  const { planId } = await t.mutation(
    api.agentApi.createExecutionPlan,
    planArgs(spaceId, backendId, qaId),
  );
  await t.run((ctx) => ctx.db.patch(plannerId, { allowedListIds: [] }));
  const args = { apiKey: PLANNER_KEY, planId };
  await expect(
    t.query(api.agentApi.getExecutionReadiness, args),
  ).rejects.toThrow(/restricted/);
  await expect(t.query(api.agentApi.getExecutionControl, args)).rejects.toThrow(
    /restricted/,
  );
});
