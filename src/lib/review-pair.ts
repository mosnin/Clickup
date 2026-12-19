// Advisory reviews. Each reviewer has one fixed half open absence.
type Reviewer = "A" | "B";
export type Eligibility = Reviewer | "Either";
export type Job = {
  duration?: 1 | 2;
  confirmed: number;
  deadline: number;
  expiry: number;
  eligible: Eligibility;
};
type Lock = { busy: number; free: number };
type Slot = { reviewer: Reviewer; tick: number };
type Repair = {
  job: 1 | 2 | 3;
  field: "deadline" | "expiry";
  to: number;
  ticks: number;
};

function extensions(jobs: Job[], slots: Slot[]) {
  const changes: Repair[] = [];
  for (const [i, slot] of slots.entries()) {
    const to = slot.tick + (jobs[i].duration ?? 1);
    for (const field of ["deadline", "expiry"] as const) {
      const ticks = to - jobs[i][field];
      if (ticks > 0)
        changes.push({
          job: i === 0 ? 1 : i === 1 ? 2 : 3,
          field,
          to,
          ticks,
        });
    }
  }
  return changes;
}

// For fixed order and reviewers, left shifting each interval can only
// improve both finish bounds. Two orders times four assignments suffice.
function intervalPair(
  jobs: [Job, Job],
  locks: Record<Reviewer, Lock>,
  limit: number,
) {
  const allowed = jobs.map((j) =>
    j.eligible === "Either" ? (["A", "B"] as const) : [j.eligible],
  );
  const start = (i: number, r: Reviewer, after: number) => {
    const t = Math.max(jobs[i].confirmed, after);
    const { busy, free } = locks[r];
    return busy < free && t < free && t + (jobs[i].duration ?? 1) > busy
      ? free
      : t;
  };
  let repair: Repair | null = null;
  for (const first of [0, 1]) {
    const second = 1 - first;
    for (const a of allowed[first])
      for (const b of allowed[second]) {
        if (limit-- <= 0) return { state: "unknown" } as const;
        const tick = start(first, a, 0);
        const next = start(
          second,
          b,
          a === b ? tick + (jobs[first].duration ?? 1) : 0,
        );
        const slots: Slot[] = [
          { reviewer: a, tick },
          { reviewer: b, tick: next },
        ];
        if (first) slots.reverse();
        const changes = extensions(jobs, slots);
        if (!changes.length) return { state: "fits", slots } as const;
        if (
          changes.length === 1 &&
          (!repair || changes[0].ticks < repair.ticks)
        )
          repair = changes[0];
      }
  }
  const alone = jobs.findIndex(
    (j, i) =>
      !allowed[i].some(
        (r) =>
          start(i, r, 0) + (j.duration ?? 1) <= Math.min(j.deadline, j.expiry),
      ),
  );
  return {
    state: "blocked",
    repair,
    shortage: null,
    conflict: {
      reviews: alone < 0 ? [1, 2] : [alone + 1],
      slots: [] as Slot[],
    },
  } as const;
}

export function reviewPair(
  jobs: [Job, Job],
  locks: Record<Reviewer, Lock>,
  limit = 16,
) {
  return reviewSchedule(jobs, locks, limit);
}

export function reviewSchedule(
  jobs: [Job, Job] | [Job, Job, Job],
  locks: Record<Reviewer, Lock>,
  limit = 216,
) {
  const reviewers = ["A", "B"] as const;
  const intervals = jobs.some((j) => j.duration === 2);
  const tick = (x: number) =>
    Number.isSafeInteger(x) &&
    x >= 0 &&
    x <= Number.MAX_SAFE_INTEGER - (intervals ? 4 : jobs.length);
  const unknown = { state: "unknown" } as const;
  if (
    !Number.isSafeInteger(limit) ||
    limit < 0 ||
    reviewers.some(
      (r) =>
        !tick(locks[r].busy) ||
        !tick(locks[r].free) ||
        locks[r].busy > locks[r].free,
    ) ||
    jobs.some(
      (j) =>
        (j.duration !== undefined && j.duration !== 1 && j.duration !== 2) ||
        ![j.confirmed, j.deadline, j.expiry].every(tick) ||
        !["A", "B", "Either"].includes(j.eligible),
    )
  )
    return unknown;

  if (intervals)
    return jobs.length === 2 ? intervalPair(jobs, locks, limit) : unknown;

  // At most n minus one other reviews can occupy earlier slots. Moving
  // earlier never increases an extension, so n slots per reviewer suffice.
  function choices(job: Job) {
    const slots: Slot[] = [];
    for (const reviewer of reviewers) {
      if (job.eligible !== "Either" && job.eligible !== reviewer) continue;
      const { busy, free } = locks[reviewer];
      let t = job.confirmed;
      for (let i = 0; i < jobs.length; i++) {
        if (busy <= t && t < free) t = free;
        slots.push({ reviewer, tick: t++ });
      }
    }
    return slots.sort((a, b) => a.tick - b.tick);
  }
  const options = jobs.map(choices);
  let repair: Repair | null = null;
  const total = options.reduce((n, slots) => n * slots.length, 1);
  for (let index = 0; index < total; index++) {
    if (index >= limit) return unknown;
    let stride = total;
    const slots = options.map((choices) => {
      stride /= choices.length;
      return choices[Math.floor(index / stride) % choices.length];
    });
    if (new Set(slots.map((s) => s.reviewer + s.tick)).size !== jobs.length)
      continue;
    const changes = extensions(jobs, slots);
    if (!changes.length) return { state: "fits", slots } as const;
    if (changes.length === 1 && (!repair || changes[0].ticks < repair.ticks))
      repair = changes[0];
  }
  // Smallest Hall witness. A truncated list already contains n slots,
  // so it cannot participate in a group with fewer slots than jobs.
  const valid = options.map((slots, i) =>
    slots.filter(
      (slot) => slot.tick < Math.min(jobs[i].deadline, jobs[i].expiry),
    ),
  );
  const unique = (slots: Slot[]) => [
    ...new Map(slots.map((slot) => [slot.reviewer + slot.tick, slot])).values(),
  ];
  const all = unique(valid.flat());
  const shortage = all.length < jobs.length ? all.length : null;
  const blocked = (reviews: number[], slots: Slot[]) =>
    ({
      state: "blocked",
      repair,
      shortage,
      conflict: { reviews, slots },
    }) as const;
  for (const [i, slots] of valid.entries())
    if (!slots.length) return blocked([i + 1], []);
  for (const [i, slots] of valid.entries())
    for (let j = i + 1; j < valid.length; j++) {
      const shared = unique([...slots, ...valid[j]]);
      if (shared.length === 1) return blocked([i + 1, j + 1], shared);
    }
  if (all.length < jobs.length)
    return blocked(
      jobs.map((_, i) => i + 1),
      all,
    );
  return unknown;
}

// Run only for a known conflict. Each alternative changes one restriction
// independently. Keep confirmations, both upper bounds and all absences fixed.
export function eligibilityOptions(
  jobs: [Job, Job] | [Job, Job, Job],
  locks: Record<Reviewer, Lock>,
  approvalAt = 0,
) {
  return transferWindows(jobs, locks, { A: approvalAt, B: approvalAt }).map(
    ({ review, reviewer }) => ({ review, reviewer }),
  );
}

export function transferWindows(
  jobs: [Job, Job] | [Job, Job, Job],
  locks: Record<Reviewer, Lock>,
  approvals: Record<Reviewer, number>,
) {
  const options: { review: number; reviewer: Reviewer; latest: number }[] = [];
  for (const [i, job] of jobs.entries()) {
    if (job.eligible === "Either") continue;
    const reviewer = job.eligible === "A" ? "B" : "A";
    const approval = approvals[reviewer];
    if (!Number.isSafeInteger(job.confirmed) || job.confirmed < 0) continue;
    if (!Number.isSafeInteger(approval) || approval < 0) continue;
    const trial: typeof jobs = [...jobs];
    if (jobs.some((j) => j.duration === 2)) {
      // Later approval only removes starts. Search for the last feasible one.
      let lo = Math.max(job.confirmed, approval),
        hi = Math.min(job.deadline, job.expiry);
      if (!Number.isSafeInteger(hi)) continue;
      let latest = -1;
      while (lo < hi) {
        const mid = lo + Math.floor((hi - lo) / 2);
        trial[i] = { ...job, confirmed: mid, eligible: reviewer };
        if (reviewSchedule(trial, locks).state === "fits") {
          latest = mid;
          lo = mid + 1;
        } else hi = mid;
      }
      if (latest >= 0) options.push({ review: i + 1, reviewer, latest });
      continue;
    }
    const { busy, free } = locks[reviewer];
    let t = Math.min(job.deadline, job.expiry) - 1;
    // In any feasible schedule at most n minus one later free slots
    // can be taken by other jobs. Jump the absence even for large ticks.
    for (let k = 0; k < jobs.length; k++, t--) {
      if (busy <= t && t < free) t = busy - 1;
      if (t < Math.max(job.confirmed, approval)) break;
      trial[i] = { ...job, confirmed: t, eligible: reviewer };
      if (reviewSchedule(trial, locks).state === "fits") {
        options.push({ review: i + 1, reviewer, latest: t });
        break;
      }
    }
  }
  return options;
}
