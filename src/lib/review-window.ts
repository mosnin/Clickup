// Advisory only. One eligible reviewer needs consecutive ticks. Confirmation
// and existing commitments are fixed. Only deadline and expiry may move.
export type ReviewWindow = {
  confirmed: number;
  deadline: number;
  expiry: number;
  busy: number;
  free: number;
};

export function reviewWindow(
  { confirmed, deadline, expiry, busy, free }: ReviewWindow,
  duration: 1 | 2 = 1,
) {
  if (
    ![confirmed, deadline, expiry, busy, free].every(
      (n) => Number.isSafeInteger(n) && n >= 0 && n < Number.MAX_SAFE_INTEGER,
    ) ||
    (duration !== 1 && duration !== 2) ||
    busy > free
  )
    return { state: "unknown" } as const;
  // If a run intersects the absence, jump to the nearest boundary.
  const overlaps = (start: number) =>
    busy < free && start < free && start > busy - duration;
  const first = overlaps(confirmed) ? free : confirmed;
  const finish = first + duration;
  if (!Number.isSafeInteger(finish)) return { state: "unknown" } as const;
  const last = Math.min(deadline, expiry) - duration;
  if (first <= last)
    return {
      state: "fits",
      first,
      last: overlaps(last) ? busy - duration : last,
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
