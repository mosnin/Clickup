// Advisory only. One eligible reviewer needs consecutive ticks. Confirmation
// and existing commitments are fixed. Only deadline and expiry may move.
type Absence = { busy: number; free: number };
export type Calendar = Absence & { second?: Absence };
export type ReviewWindow = Calendar & {
  confirmed: number;
  deadline: number;
  expiry: number;
};

// Visit absences in travel order. A jump past one interval can intersect
// the next, even if neither interval alone covers the whole window.
export function calendarBlocks(
  calendar: Calendar,
  valid: (tick: number) => boolean,
) {
  const blocks =
    calendar.second === undefined ? [calendar] : [calendar, calendar.second];
  if (
    blocks.some(
      (b) => !b || !valid(b.busy) || !valid(b.free) || b.busy > b.free,
    )
  )
    return null;
  return blocks.filter((b) => b.busy < b.free).sort((a, b) => a.busy - b.busy);
}

export function nextStart(blocks: Absence[], start: number, duration: number) {
  for (const { busy, free } of blocks)
    if (start < free && start > busy - duration) start = free;
  return start;
}

export function previousStart(
  blocks: Absence[],
  start: number,
  duration: number,
) {
  for (let i = blocks.length - 1; i >= 0; i--) {
    const { busy, free } = blocks[i];
    if (start < free && start > busy - duration) start = busy - duration;
  }
  return start;
}

export function reviewWindow(input: ReviewWindow, duration: 1 | 2 = 1) {
  const { confirmed, deadline, expiry } = input;
  const tick = (n: number) =>
    Number.isSafeInteger(n) && n >= 0 && n < Number.MAX_SAFE_INTEGER;
  const blocks = calendarBlocks(input, tick);
  if (
    !blocks ||
    ![confirmed, deadline, expiry].every(tick) ||
    (duration !== 1 && duration !== 2)
  )
    return { state: "unknown" } as const;
  const first = nextStart(blocks, confirmed, duration);
  const finish = first + duration;
  if (!Number.isSafeInteger(finish)) return { state: "unknown" } as const;
  const last = Math.min(deadline, expiry) - duration;
  if (first <= last)
    return {
      state: "fits",
      first,
      last: previousStart(blocks, last, duration),
    } as const;

  const late = finish > deadline;
  const stale = finish > expiry;
  const repair =
    late && stale
      ? null
      : ({
          field: late ? "deadline" : "expiry",
          to: finish,
          ticks: finish - (late ? deadline : expiry),
        } as const);
  return { state: "blocked", first, late, stale, repair } as const;
}
