// Advisory unit jobs. Each reviewer has one fixed half open absence.
type Reviewer = "A" | "B";
export type Eligibility = Reviewer | "Either";
export type Job = {
  confirmed: number;
  deadline: number;
  expiry: number;
  eligible: Eligibility;
};
type Lock = { busy: number; free: number };
type Slot = { reviewer: Reviewer; tick: number };
type Repair = {
  job: 1 | 2;
  field: "deadline" | "expiry";
  to: number;
  ticks: number;
};

export function reviewPair(
  jobs: [Job, Job],
  locks: Record<Reviewer, Lock>,
  limit = 16,
) {
  const reviewers = ["A", "B"] as const;
  const tick = (x: number) =>
    Number.isSafeInteger(x) && x >= 0 && x <= Number.MAX_SAFE_INTEGER - 2;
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
        ![j.confirmed, j.deadline, j.expiry].every(tick) ||
        !["A", "B", "Either"].includes(j.eligible),
    )
  )
    return unknown;

  // One competing job can occupy at most one earlier slot. Moving earlier
  // never increases an extension, so two free slots per reviewer suffice.
  function choices(job: Job) {
    const slots: Slot[] = [];
    for (const reviewer of reviewers) {
      if (job.eligible !== "Either" && job.eligible !== reviewer) continue;
      const { busy, free } = locks[reviewer];
      const next = (t: number) => (busy <= t && t < free ? free : t);
      const first = next(job.confirmed);
      slots.push(
        { reviewer, tick: first },
        { reviewer, tick: next(first + 1) },
      );
    }
    return slots.sort((a, b) => a.tick - b.tick);
  }
  const [left, right] = jobs.map(choices);
  let repair: Repair | null = null;
  for (const a of left)
    for (const b of right) {
      if (limit-- === 0) return unknown;
      if (a.reviewer === b.reviewer && a.tick === b.tick) continue;
      const changes: Repair[] = [];
      for (const i of [0, 1] as const) {
        const to = (i === 0 ? a : b).tick + 1;
        for (const field of ["deadline", "expiry"] as const) {
          const ticks = to - jobs[i][field];
          if (ticks > 0)
            changes.push({ job: i === 0 ? 1 : 2, field, to, ticks });
        }
      }
      if (!changes.length) return { state: "fits", slots: [a, b] } as const;
      if (changes.length === 1 && (!repair || changes[0].ticks < repair.ticks))
        repair = changes[0];
    }
  return { state: "blocked", repair } as const;
}
