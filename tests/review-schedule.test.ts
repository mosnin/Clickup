import { expect, it } from "vitest";
import { reviewPair, reviewSchedule, type Job } from "../src/lib/review-pair";

const open = { busy: 0, free: 0 };
const calendar = { A: open, B: open };
const first: Job = { confirmed: 0, deadline: 1, expiry: 1, eligible: "Either" };
const last: Job = { ...first, eligible: "A", expiry: 2 };

it("requires a third slot despite three successful pair checks", () => {
  const jobs: [Job, Job, Job] = [first, first, last];
  for (const [i, j] of [
    [0, 1],
    [1, 2],
    [0, 2],
  ])
    expect(reviewPair([jobs[i], jobs[j]], calendar).state).toBe("fits");
  expect(reviewSchedule(jobs, calendar)).toEqual({
    state: "blocked",
    shortage: 2,
    repair: { job: 3, field: "deadline", to: 2, ticks: 1 },
  });
  expect(reviewSchedule(jobs, calendar, 107).state).toBe("unknown");
  expect(
    reviewSchedule([first, first, { ...last, confirmed: NaN }], calendar).state,
  ).toBe("unknown");
  expect(
    reviewSchedule(
      [first, first, { ...last, deadline: Number.MAX_SAFE_INTEGER - 2 }],
      calendar,
    ).state,
  ).toBe("unknown");
});

it("checks three reviews against explicit slots and independent bound changes", () => {
  const locks = [open, { busy: 0, free: 1 }, { busy: 1, free: 2 }];
  const samples: Job[] = [];
  for (const eligible of ["A", "B", "Either"] as const)
    for (const [confirmed, deadline, expiry] of [
      [0, 1, 1],
      [0, 1, 3],
      [0, 3, 1],
      [1, 2, 3],
      [0, 3, 3],
    ])
      samples.push({ confirmed, deadline, expiry, eligible });
  let total = 0,
    fits = 0,
    repairs = 0,
    pairMisses = 0;
  for (const A of locks)
    for (const B of locks) {
      function available(j: Job) {
        const slots: string[] = [];
        for (let t = j.confirmed; t < j.deadline && t < j.expiry; t++)
          for (const [name, lock] of Object.entries({ A, B }))
            if (
              (j.eligible === "Either" || j.eligible === name) &&
              (t < lock.busy || t >= lock.free)
            )
              slots.push(name + t);
        return slots;
      }
      const can = ([a, b, c]: string[][]) =>
        a.some((x) =>
          b.some((y) => x !== y && c.some((z) => z !== x && z !== y)),
        );
      for (const x of samples)
        for (const y of samples)
          for (const z of samples) {
            const jobs: [Job, Job, Job] = [x, y, z];
            const sets = jobs.map(available);
            const result = reviewSchedule(jobs, { A, B });
            total++;
            if (can(sets)) {
              fits++;
              if (result.state !== "fits") throw Error("missed schedule");
              const slots = result.slots.map((s) => s.reviewer + s.tick);
              if (
                new Set(slots).size !== 3 ||
                slots.some((s, i) => !sets[i].includes(s))
              )
                throw Error("invalid schedule");
              continue;
            }
            if (result.state !== "blocked")
              throw Error("false fit or incomplete search");
            const count = new Set(sets.flat()).size;
            if (result.shortage !== (count < 3 ? count : null))
              throw Error("wrong capacity");
            if (
              sets.every((a, i) =>
                a.some((s) => sets[(i + 1) % 3].some((t) => t !== s)),
              )
            )
              pairMisses++;
            // Even a repaired job has an unchanged upper bound at most three.
            const options = [];
            for (const ticks of [1, 2])
              for (const [i, job] of jobs.entries())
                for (const field of ["deadline", "expiry"] as const) {
                  const to = job[field] + ticks;
                  const changed = sets.slice();
                  changed[i] = available({ ...job, [field]: to });
                  if (can(changed))
                    options.push({ job: i + 1, field, to, ticks });
                }
            const r = result.repair;
            if (options.length) {
              repairs++;
              if (
                !r ||
                r.ticks !== options[0].ticks ||
                !options.some(
                  (o) =>
                    o.job === r.job &&
                    o.field === r.field &&
                    o.to === r.to &&
                    o.ticks === r.ticks,
                )
              )
                throw Error("wrong minimum repair");
            } else if (r) throw Error("invented repair");
          }
    }
  expect({ total, fits, repairs, pairMisses }).toEqual({
    total: 30375,
    fits: 8793,
    repairs: 11388,
    pairMisses: 1564,
  });
}, 20000);
