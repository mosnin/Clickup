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
  job: 1 | 2 | 3;
  field: "deadline" | "expiry";
  to: number;
  ticks: number;
};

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
  const tick = (x: number) =>
    Number.isSafeInteger(x) &&
    x >= 0 &&
    x <= Number.MAX_SAFE_INTEGER - jobs.length;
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
  const eligible = new Set<string>();
  for (const [i, slots] of options.entries())
    for (const slot of slots)
      if (slot.tick < Math.min(jobs[i].deadline, jobs[i].expiry))
        eligible.add(slot.reviewer + slot.tick);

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
    const changes: Repair[] = [];
    for (const [i, slot] of slots.entries()) {
      const to = slot.tick + 1;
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
    if (!changes.length) return { state: "fits", slots } as const;
    if (changes.length === 1 && (!repair || changes[0].ticks < repair.ticks))
      repair = changes[0];
  }
  // A count below demand is exact even though longer calendars are truncated.
  const shortage = eligible.size < jobs.length ? eligible.size : null;
  return { state: "blocked", repair, shortage } as const;
}
