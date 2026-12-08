// Where a tool call Govern held for approval ended up (Admetos ADR 0026),
// as Operate records it on the task people were asked to approve. Pure, so
// the backend that records it, the queues that stop asking, and the task page
// that says it all read one definition.
//
// Govern publishes `call_approval.decided` (approved, denied, expired) and,
// after an approved call runs, `call_approval.executed` (executed, failed,
// refused). The bus does not promise order, so each status has a rank and the
// higher one wins: a run's outcome after its decision, whichever arrived
// first. A run's outcome only ever follows an approval, so it also means the
// call was approved.

export const CALL_APPROVAL_STATUSES = [
  "approved",
  "denied",
  "expired",
  "executed",
  "failed",
  "refused",
] as const;
export type CallApprovalStatus = (typeof CALL_APPROVAL_STATUSES)[number];

const RANK: Record<CallApprovalStatus, number> = {
  approved: 1,
  denied: 2,
  expired: 2,
  executed: 3,
  failed: 3,
  refused: 3,
};

/** The status a task converges on, whatever order the two events arrive in. */
export function mergeCallApproval(
  current: CallApprovalStatus | undefined,
  next: CallApprovalStatus,
): CallApprovalStatus {
  return current !== undefined && RANK[current] >= RANK[next] ? current : next;
}

/** The call will never run: nobody should be asked about it again. */
export function callApprovalEnded(
  status: CallApprovalStatus | undefined,
): status is "denied" | "expired" {
  return status === "denied" || status === "expired";
}

/** Govern approved it, whether or not it has run since. */
export function callApprovalGranted(
  status: CallApprovalStatus | undefined,
): boolean {
  return status !== undefined && !callApprovalEnded(status);
}

/**
 * Whether a task still waits on somebody's approval. A held call that Govern
 * has decided waits on nobody, even while its task is still open.
 */
export function awaitingApproval(task: {
  requiresApproval?: boolean;
  approvedAt?: number;
  callApproval?: CallApprovalStatus;
}): boolean {
  return (
    task.requiresApproval === true &&
    task.approvedAt === undefined &&
    task.callApproval === undefined
  );
}

/** Why an approval of a decided call is refused. */
export function approveRefusal(status: CallApprovalStatus): string {
  if (status === "denied") return "This call was denied, so it can no longer be approved.";
  if (status === "expired") return "This call expired, so it can no longer be approved.";
  return "This call was already approved.";
}

/** Why completing a call that will never run is refused. Closing it is fine. */
export function completeRefusal(status: "denied" | "expired"): string {
  return status === "denied"
    ? "This call was denied, so it can no longer run."
    : "This call expired, so it can no longer run.";
}

/** The task page's one line about it, where the approval state is shown. */
export const CALL_APPROVAL_LINE: Record<CallApprovalStatus, string> = {
  approved: "Approved",
  denied: "Denied",
  expired: "Expired",
  executed: "Approved, the call ran",
  failed: "Approved, the call failed",
  refused: "Approved, policy stopped the call",
};
