import { expect, it } from "vitest";
import { reviewPair, type Job } from "../src/lib/review-pair";

const locks = [
  { busy: 0, free: 0 },
  { busy: 0, free: 1 },
  { busy: 1, free: 2 },
  { busy: 0, free: 2 },
];
const jobs: Job[] = [];
for (const confirmed of [0, 1])
  for (const deadline of [0, 1, 2])
    for (const expiry of [0, 1, 2])
      for (const eligible of ["A", "B", "Either"] as const)
        jobs.push({ confirmed, deadline, expiry, eligible });

it("matches explicit calendars and every possible single bound extension", () => {
  let count = 0,
    collisions = 0,
    fits = 0,
    repairs = 0;
  for (const A of locks)
    for (const B of locks) {
      // One unmodified bound remains <= 2 even after a repair.
      function available(j: Job) {
        const slots: string[] = [];
        for (const [name, lock] of Object.entries({ A, B })) {
          if (j.eligible !== "Either" && name !== j.eligible) continue;
          for (let t = j.confirmed; t < Math.min(j.deadline, j.expiry); t++)
            if (t < lock.busy || t >= lock.free) slots.push(name + t);
        }
        return slots;
      }
      for (const x of jobs)
        for (const y of jobs) {
          count++;
          const left = available(x),
            right = available(y);
          const can = (a: string[], b: string[]) =>
            a.some((s) => b.some((t) => s !== t));
          const r = reviewPair([x, y], { A, B });
          if (can(left, right)) {
            fits++;
            if (r.state !== "fits") throw Error("missed assignment");
            const [a, b] = r.slots.map((s) => s.reviewer + s.tick);
            if (a === b || !left.includes(a) || !right.includes(b))
              throw Error("invalid assignment");
            continue;
          }
          if (left.length && right.length) collisions++;
          if (r.state !== "blocked") throw Error("false feasibility");
          const options: NonNullable<typeof r.repair>[] = [];
          for (const ticks of [1, 2])
            for (const field of ["deadline", "expiry"] as const) {
              const extend = (j: Job) =>
                available({ ...j, [field]: j[field] + ticks });
              if (can(extend(x), right))
                options.push({ job: 1, field, to: x[field] + ticks, ticks });
              if (can(left, extend(y)))
                options.push({ job: 2, field, to: y[field] + ticks, ticks });
            }
          if (!options.length) {
            if (r.repair) throw Error("invented repair");
          } else {
            repairs++;
            if (
              !options.some(
                (o) =>
                  o.ticks === options[0].ticks &&
                  o.job === r.repair?.job &&
                  o.field === r.repair.field &&
                  o.to === r.repair.to &&
                  o.ticks === r.repair.ticks,
              )
            )
              throw Error("wrong repair");
          }
        }
    }
  expect({ count, fits, collisions, repairs }).toEqual({
    count: 46656,
    fits: 1131,
    collisions: 556,
    repairs: 4328,
  });
});
it("keeps incomplete searches and missing inputs unknown", () => {
  const j: Job = { confirmed: 0, deadline: 1, expiry: 2, eligible: "Either" };
  const calendar = { A: locks[0], B: locks[1] };
  expect(reviewPair([j, j], calendar, 3)).toEqual({ state: "unknown" });
  expect(reviewPair([j, { ...j, expiry: NaN }], calendar)).toEqual({
    state: "unknown",
  });
  expect(reviewPair([j, j], { ...calendar, B: { busy: 2, free: 1 } })).toEqual({
    state: "unknown",
  });
});
