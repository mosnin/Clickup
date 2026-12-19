import { expect, it } from "vitest";
import {
  transferWindows,
  eligibilityOptions,
  reviewPair,
  reviewSchedule,
  type Job,
} from "../src/lib/review-pair";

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
    conflict: {
      reviews: [1, 2, 3],
      slots: [
        { reviewer: "A", tick: 0 },
        { reviewer: "B", tick: 0 },
      ],
    },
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
    rescued = 0,
    singles = 0,
    delayed = 0,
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
            const expected = jobs.flatMap((job, i) => {
              if (job.eligible === "Either") return [];
              const changed = sets.slice();
              changed[i] = available({ ...job, eligible: "Either" });
              return can(changed)
                ? [
                    {
                      review: i + 1,
                      reviewer: job.eligible === "A" ? "B" : "A",
                    },
                  ]
                : [];
            });
            const actual = eligibilityOptions(jobs, { A, B });
            if (JSON.stringify(expected) !== JSON.stringify(actual))
              throw Error(JSON.stringify({ jobs, A, B, expected, actual }));
            const deadlines = expected.map(({ review, reviewer }) => {
              const changed = sets.slice();
              const slots = available({
                ...jobs[review - 1],
                eligible: "Either",
              }).filter((s) => s.startsWith(reviewer));
              const latest = Math.max(
                ...slots
                  .filter((slot) => {
                    changed[review - 1] = [slot];
                    return can(changed);
                  })
                  .map((slot) => Number(slot.slice(1))),
              );
              return { review, reviewer, latest };
            });
            for (const { review, reviewer, latest } of deadlines) {
              const next = transferWindows(
                jobs,
                { A, B },
                { A: latest + 1, B: latest + 1 },
              );
              if (
                next.some((d) => d.review === review && d.reviewer === reviewer)
              )
                throw Error("late approval");
            }
            for (const approvals of [
              { A: 0, B: 0 },
              { A: 0, B: 1 },
              { A: 1, B: 0 },
            ]) {
              const want = deadlines.filter(
                (d) => d.latest >= approvals[d.reviewer as "A" | "B"],
              );
              const got = transferWindows(jobs, { A, B }, approvals);
              if (JSON.stringify(got) !== JSON.stringify(want))
                throw Error(
                  JSON.stringify({ jobs, A, B, approvals, got, want }),
                );
            }
            if (actual.length) rescued++;
            singles += actual.length;
            // Filter explicit slots, independent of the planner's start bound.
            const afterApproval = expected.filter(({ review, reviewer }) => {
              const changed = sets.slice();
              changed[review - 1] = available({
                ...jobs[review - 1],
                eligible: "Either",
              }).filter(
                (slot) => slot[0] === reviewer && Number(slot.slice(1)) >= 1,
              );
              return can(changed);
            });
            const later = eligibilityOptions(jobs, { A, B }, 1);
            if (JSON.stringify(later) !== JSON.stringify(afterApproval))
              throw Error(JSON.stringify({ jobs, A, B, afterApproval, later }));
            delayed += later.length;
            const { reviews, slots } = result.conflict;
            const members = reviews.map((n) => sets[n - 1]);
            const union = new Set(members.flat());
            const witness = new Set(slots.map((s) => s.reviewer + s.tick));
            if (
              new Set(reviews).size !== reviews.length ||
              union.size >= members.length ||
              witness.size !== union.size ||
              slots.length !== union.size ||
              slots.some((s) => !union.has(s.reviewer + s.tick))
            )
              throw Error("inaccurate conflict");
            // Removing any member must restore feasibility within the group.
            const smaller = (group: string[][]) =>
              group.length === 0 ||
              (group.length === 1
                ? group[0].length > 0
                : group[0].some((x) => group[1].some((y) => x !== y)));
            for (const i of members.keys())
              if (!smaller(members.filter((_, j) => i !== j)))
                throw Error("redundant review");
            if (reviews.length > 1 && sets.some((s) => !s.length))
              throw Error("missed singleton");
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
  expect(delayed).toBe(1656);
  expect({ rescued, singles }).toEqual({ rescued: 3324, singles: 4716 });
  expect({ total, fits, repairs, pairMisses }).toEqual({
    total: 30375,
    fits: 8793,
    repairs: 11388,
    pairMisses: 1564,
  });
}, 20000);

it("isolates a restricted pair even when three slots exist", () => {
  const restricted: Job = { ...first, eligible: "A" };
  const other: Job = { ...first, eligible: "B", deadline: 2, expiry: 2 };
  for (const jobs of [
    [other, restricted, restricted],
    [restricted, other, restricted],
    [restricted, restricted, other],
  ] as [Job, Job, Job][]) {
    const pair = jobs.flatMap((j, i) => (j === restricted ? [i + 1] : []));
    expect(reviewSchedule(jobs, calendar)).toEqual({
      state: "blocked",
      shortage: null,
      repair: null,
      conflict: { reviews: pair, slots: [{ reviewer: "A", tick: 0 }] },
    });
    expect(eligibilityOptions(jobs, calendar)).toEqual(
      pair.map((review) => ({ review, reviewer: "B" })),
    );
    expect(
      eligibilityOptions(jobs, { A: open, B: { busy: 0, free: 1 } }),
    ).toEqual([]);
    for (const n of pair) {
      const changed: [Job, Job, Job] = [...jobs];
      changed[n - 1] = first;
      expect(reviewSchedule(changed, calendar).state).toBe("fits");
    }
    expect(reviewSchedule(jobs, calendar, 1).state).toBe("unknown");
  }
});

it("applies approval time only to the proposed transfer", () => {
  const locked: Job = { ...first, eligible: "A" };
  const backup: Job = { ...first, eligible: "B", deadline: 2, expiry: 2 };
  const jobs: [Job, Job, Job] = [locked, locked, backup];
  expect(eligibilityOptions(jobs, calendar, 1)).toEqual([]);
  const later: [Job, Job, Job] = [
    locked,
    { ...backup, eligible: "A" },
    { ...first, eligible: "B" },
  ];
  const busy = { A: { busy: 1, free: 2 }, B: open };
  expect(eligibilityOptions(later, busy, 1)).toEqual([
    { review: 2, reviewer: "B" },
  ]);
  expect(eligibilityOptions(later, busy, 2)).toEqual([]);
  expect(eligibilityOptions(later, busy, NaN)).toEqual([]);
});

it("keeps each backup approval separate and finds its last safe tick", () => {
  const jobs: [Job, Job, Job] = [
    { ...first, eligible: "A" },
    { ...first, eligible: "A" },
    { ...first, eligible: "B", expiry: 3, deadline: 3 },
  ];
  expect(transferWindows(jobs, calendar, { A: 0, B: 1 })).toEqual([]);
  expect(transferWindows(jobs, calendar, { A: 1, B: 0 })).toEqual([
    { review: 1, reviewer: "B", latest: 0 },
    { review: 2, reviewer: "B", latest: 0 },
  ]);
});

it("jumps a long absence and does not replace missing confirmation with a guess", () => {
  const job: Job = { ...first, eligible: "A", deadline: 1e12, expiry: 1e12 };
  const locks = { A: { busy: 0, free: 1e12 }, B: { busy: 3, free: 1e12 } };
  const other: Job = {
    ...first,
    eligible: "B",
    confirmed: 2,
    deadline: 3,
    expiry: 3,
  };
  expect(transferWindows([job, other], locks, { A: 0, B: 1 })).toEqual([
    { review: 1, reviewer: "B", latest: 1 },
  ]);
  expect(transferWindows([job, other], locks, { A: 0, B: 2 })).toEqual([]);
  expect(
    transferWindows([{ ...job, confirmed: NaN }, other], locks, { A: 0, B: 1 }),
  ).toEqual([]);
});

it("fits a continuous review between two short reviews in every order", () => {
  const a: Job = { ...first, eligible: "A" };
  const b: Job = { ...a, duration: 2, deadline: 4, expiry: 4 };
  const c: Job = { ...a, deadline: 5, expiry: 5 };
  const locks = { A: { busy: 1, free: 2 }, B: open };
  for (const jobs of [
    [a, b, c],
    [a, c, b],
    [b, a, c],
    [b, c, a],
    [c, a, b],
    [c, b, a],
  ] as [Job, Job, Job][]) {
    expect(reviewSchedule(jobs, locks)).toEqual({
      state: "fits",
      slots: jobs.map((j) => ({
        reviewer: "A",
        tick: j === a ? 0 : j === b ? 2 : 4,
      })),
    });
    const tight: [Job, Job, Job] = [...jobs];
    tight[jobs.indexOf(c)] = { ...c, deadline: 4 };
    expect(reviewSchedule(tight, locks)).toMatchObject({
      state: "blocked",
      conflict: { reviews: [1, 2, 3] },
      repair: { job: jobs.indexOf(c) + 1, field: "deadline", to: 5, ticks: 1 },
    });
    expect(transferWindows(tight, locks, { A: 0, B: 2 })).toContainEqual({
      review: jobs.indexOf(b) + 1,
      reviewer: "B",
      latest: 2,
    });
    expect(reviewSchedule(tight, locks, 5).state).toBe("unknown");
  }
  expect(reviewSchedule([a, a, b], locks)).toMatchObject({
    state: "blocked",
    conflict: { reviews: [1, 2] },
  });
  expect(
    reviewSchedule([a, b, { ...b, expiry: Number.MAX_SAFE_INTEGER - 4 }], locks)
      .state,
  ).toBe("unknown");
});

it("preserves split absences in every order and finds the minimum extension", () => {
  const a: Job = {
    ...first,
    eligible: "A",
    duration: 2,
    deadline: 4,
    expiry: 5,
  };
  const b: Job = { ...first, eligible: "B" };
  const c: Job = { ...b, deadline: 2, expiry: 2 };
  const split = { busy: 0, free: 1, second: { busy: 2, free: 3 } };
  const adjacent = { ...split, second: { busy: 1, free: 2 } };
  for (const jobs of [
    [a, b, c],
    [a, c, b],
    [b, a, c],
    [b, c, a],
    [c, a, b],
    [c, b, a],
  ] as [Job, Job, Job][]) {
    const job = jobs.indexOf(a) + 1;
    expect(reviewSchedule(jobs, { A: split, B: open })).toMatchObject({
      state: "blocked",
      conflict: { reviews: [job] },
      repair: { job, field: "deadline", to: 5, ticks: 1 },
    });
    expect(reviewSchedule(jobs, { A: adjacent, B: open }).state).toBe("fits");
    expect(
      reviewSchedule(jobs, {
        A: { ...split, second: { busy: 2, free: NaN } },
        B: open,
      }).state,
    ).toBe("unknown");
  }
  const short: Job = { ...a, duration: 1, deadline: 3 };
  const both = { A: { busy: 0, free: 3 }, B: split };
  expect(
    transferWindows(
      [short, { ...b, confirmed: 4, deadline: 5, expiry: 5 }],
      both,
      { A: 0, B: 0 },
    ),
  ).toEqual([{ review: 1, reviewer: "B", latest: 1 }]);
});
