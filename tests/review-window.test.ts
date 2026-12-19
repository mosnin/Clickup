import { expect, it } from "vitest";
import { reviewWindow, type ReviewWindow } from "@/lib/review-window";
import { matchWave } from "../convex/allocation";

// Materialize each tick, then try every one-bound extension in cost order.
function enumerate(w: ReviewWindow, duration: 1 | 2 = 1) {
  const freeTicks = Array.from({ length: 8 }, (_, i) => i).filter(
    (t) => t >= w.confirmed && (t < w.busy || t >= w.free),
  );
  const available = freeTicks.filter(
    (t) => duration === 1 || freeTicks.includes(t + 1),
  );
  const starts = (d: number, e: number) =>
    available.filter((t) => t + duration <= d && t + duration <= e);
  const valid = starts(w.deadline, w.expiry);
  if (valid.length)
    return { state: "fits", first: valid[0], last: valid.at(-1) };
  let repair = null;
  outer: for (let ticks = 1; ticks <= 8; ticks++) {
    for (const field of ["deadline", "expiry"] as const) {
      const to = w[field] + ticks;
      const changed = { ...w, [field]: to };
      if (starts(changed.deadline, changed.expiry).length) {
        repair = { field, to, ticks };
        break outer;
      }
    }
  }
  return {
    state: "blocked",
    first: available[0],
    late: !starts(w.deadline, 8).length,
    stale: !starts(8, w.expiry).length,
    repair,
  };
}
it("distinguishes an available slot from a timely review", () => {
  expect(
    matchWave([{ taskRef: "review", options: ["a"] }], new Map([["a", 1]]), 1),
  ).toHaveLength(1);
  const base = { confirmed: 2, busy: 2, free: 4, deadline: 6, expiry: 4 };
  expect([3, 4, 5].map((expiry) => reviewWindow({ ...base, expiry }))).toEqual([
    {
      state: "blocked",
      first: 4,
      late: false,
      stale: true,
      repair: { field: "expiry", to: 5, ticks: 2 },
    },
    {
      state: "blocked",
      first: 4,
      late: false,
      stale: true,
      repair: { field: "expiry", to: 5, ticks: 1 },
    },
    { state: "fits", first: 4, last: 4 },
  ]);
  for (const free of [NaN, 1, Infinity, 3.5, Number.MAX_SAFE_INTEGER])
    expect(reviewWindow({ ...base, free }).state).toBe("unknown");
});
it("agrees with independent enumeration on feasibility, conflict and minimum repair", () => {
  let cases = 0;
  for (let confirmed = 0; confirmed <= 6; confirmed++)
    for (let deadline = 0; deadline <= 6; deadline++)
      for (let expiry = 0; expiry <= 6; expiry++)
        for (let busy = 0; busy <= 6; busy++)
          for (let free = busy; free <= 6; free++) {
            const w = { confirmed, deadline, expiry, busy, free };
            for (const duration of [1, 2] as const)
              expect(
                reviewWindow(w, duration),
                JSON.stringify({ w, duration }),
              ).toEqual(enumerate(w, duration));
            cases++;
          }
  expect(cases).toBe(9604);
});

it("never stitches two single ticks across an absence", () => {
  const split = { confirmed: 0, busy: 1, free: 2, deadline: 3, expiry: 5 };
  expect(reviewWindow(split, 2)).toEqual({
    state: "blocked",
    first: 2,
    late: true,
    stale: false,
    repair: { field: "deadline", to: 4, ticks: 1 },
  });
  expect(reviewWindow({ ...split, free: 1 }, 2)).toEqual({
    state: "fits",
    first: 0,
    last: 1,
  });
  expect(
    reviewWindow({ ...split, free: Number.MAX_SAFE_INTEGER - 1 }, 2).state,
  ).toBe("unknown");
});

it("seeks in both directions across unordered and overlapping absences", () => {
  const input = {
    confirmed: 0,
    deadline: 6,
    expiry: 6,
    busy: 4,
    free: 5,
    second: { busy: 2, free: 4 },
  };
  expect(reviewWindow(input, 2)).toEqual({ state: "fits", first: 0, last: 0 });
  expect(
    reviewWindow({ ...input, confirmed: 1, second: { busy: 2, free: 5 } }, 2),
  ).toMatchObject({ state: "blocked", first: 5 });
});
