// Advisory only. One eligible reviewer needs one whole tick. Confirmation
// and existing commitments are fixed. Only deadline and expiry may move.
export type ReviewWindow = {
  confirmed: number;
  deadline: number;
  expiry: number;
  busy: number;
  free: number;
};

export function reviewWindow({
  confirmed,
  deadline,
  expiry,
  busy,
  free,
}: ReviewWindow) {
  if (
    ![confirmed, deadline, expiry, busy, free].every(
      (n) => Number.isSafeInteger(n) && n >= 0 && n < Number.MAX_SAFE_INTEGER,
    ) ||
    busy > free
  )
    return { state: "unknown" } as const;
  const locked = (tick: number) => busy <= tick && tick < free;
  const first = locked(confirmed) ? free : confirmed;
  const last = Math.min(deadline, expiry) - 1;
  if (first <= last)
    return {
      state: "fits",
      first,
      last: locked(last) ? busy - 1 : last,
    } as const;

  // No earlier start exists. Each failed bound must move to at least first+1.
  const late = first >= deadline;
  const stale = first >= expiry;
  const repair =
    late && stale
      ? null
      : ({
          field: late ? "deadline" : "expiry",
          to: first + 1,
          ticks: first + 1 - (late ? deadline : expiry),
        } as const);
  return { state: "blocked", first, late, stale, repair } as const;
}
