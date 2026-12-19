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

it("reserves uninterrupted time in either input order and stops on incomplete searches", () => {
  const a: Job = { confirmed: 0, deadline: 4, expiry: 4, eligible: "A" };
  const b: Job = { ...a, duration: 2 };
  const calendar = { A: locks[2], B: locks[0] };
  for (const reverse of [false, true]) {
    const slots = [
      { reviewer: "A", tick: 2 },
      { reviewer: "A", tick: 0 },
    ];
    expect(reviewPair(reverse ? [a, b] : [b, a], calendar)).toEqual({
      state: "fits",
      slots: reverse ? slots.reverse() : slots,
    });
  }
  expect(reviewPair([b, b], calendar, 1).state).toBe("unknown");
  expect(reviewPair([b, { ...b, deadline: NaN }], calendar).state).toBe(
    "unknown",
  );
});

it("matches enumeration for interval assignments and minimum single changes", () => {
  const cases: Job[] = [];
  for (const duration of [1, 2] as const)
    for (const eligible of ["A", "Either", "B"] as const)
      for (const confirmed of [0, 1])
        for (const [deadline, expiry] of [
          [2, 4],
          [4, 3],
          [4, 4],
        ])
          cases.push({ duration, eligible, confirmed, deadline, expiry });
  for (const A of locks)
    for (const B of locks) {
      // An unchanged upper bound always remains at or below four.
      const choices = cases.map((j) => {
        const slots = [];
        for (const [reviewer, lock] of Object.entries({ A, B })) {
          if (j.eligible !== "Either" && j.eligible !== reviewer) continue;
          for (let tick = j.confirmed; tick + j.duration! <= 4; tick++) {
            const end = tick + j.duration!;
            if (
              Array.from({ length: j.duration! }, (_, i) => tick + i).some(
                (t) => t >= lock.busy && t < lock.free,
              )
            )
              continue;
            const changes = (["deadline", "expiry"] as const)
              .filter((k) => end > j[k])
              .map((field) => ({ field, to: end, ticks: end - j[field] }));
            slots.push({ reviewer, tick, end, changes });
          }
        }
        return slots;
      });
      for (const [i, x] of cases.entries())
        for (const [j, y] of cases.entries()) {
          if (x.duration === 1 && y.duration === 1) continue;
          const result = reviewPair([x, y], { A, B });
          let fits = false,
            witness = false,
            minimum = Infinity,
            repair = false;
          for (const a of choices[i])
            for (const b of choices[j]) {
              if (a.reviewer === b.reviewer && a.end > b.tick && b.end > a.tick)
                continue;
              const count = a.changes.length + b.changes.length;
              if (!count) {
                fits = true;
                if (
                  result.state === "fits" &&
                  [a, b].every(
                    (s, k) =>
                      result.slots[k].reviewer === s.reviewer &&
                      result.slots[k].tick === s.tick,
                  )
                )
                  witness = true;
              } else if (count === 1) {
                const change = a.changes[0] ?? b.changes[0];
                minimum = Math.min(minimum, change.ticks);
                if (
                  result.state === "blocked" &&
                  result.repair?.job === (a.changes.length ? 1 : 2) &&
                  result.repair.field === change.field &&
                  result.repair.to === change.to
                )
                  repair = true;
              }
            }
          if (
            fits
              ? !witness
              : result.state !== "blocked" ||
                (minimum === Infinity
                  ? result.repair !== null
                  : !repair || result.repair?.ticks !== minimum)
          )
            throw Error(JSON.stringify({ x, y, A, B, result, minimum }));
        }
    }
});
