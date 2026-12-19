import { ReviewWindowCheck } from "./review-window-check";

type StaffingProps = {
  coverage?: { horizonHours: number; limit: number; truncated: boolean };
  remaining: number;
  allocation: {
    matched: number;
    ordered: number;
    pairs: { taskRef: string; agentId: string }[];
  } | null;
  agents: { agentId: string; name: string }[];
};

export function StaffingAdvice({
  coverage,
  remaining,
  allocation,
  agents,
}: StaffingProps) {
  // Older snapshots have no coverage indicator. A missing count cannot
  // establish headroom, even if a previous comparison is still cached.
  if (!coverage || coverage.truncated) {
    return (
      <p role="status" className="w-full text-xs text-muted-foreground">
        {coverage
          ? `More than ${coverage.limit} waves in the last ${coverage.horizonHours} hours.`
          : "Dispatch history unavailable."}{" "}
        Check the full dispatch history before promising capacity. Staffing
        comparison unavailable.
      </p>
    );
  }
  return (
    <>
      <span className="rounded-full bg-muted px-2 py-0.5 text-tiny font-medium text-muted-foreground">
        {remaining} policy capacity · {coverage.horizonHours}h
      </span>
      {allocation && allocation.matched > allocation.ordered && (
        <details className="w-full text-xs text-foreground">
          <summary className="cursor-pointer font-medium">
            Compare staffing · {allocation.matched} tasks fit together,{" "}
            {allocation.ordered} in queue order
          </summary>
          <p className="mt-1 text-muted-foreground">
            This comparison uses current slots and skills. Dispatch still
            follows queue order. Deadlines and costs need separate review.
          </p>
          <ul className="mt-1">
            {allocation.pairs.map((pair) => (
              <li key={pair.taskRef}>
                {pair.taskRef} ·{" "}
                {agents.find((a) => a.agentId === pair.agentId)?.name}
              </li>
            ))}
          </ul>
        </details>
      )}
      <ReviewWindowCheck />
    </>
  );
}
