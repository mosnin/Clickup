import type { Id } from "./_generated/dataModel";
import type { QueryCtx } from "./_generated/server";
import { latestDecision, route, spending } from "./providerAuthority";
import { workFor } from "./providerPolicy";
import { discovery } from "./providers";
import { executionPolicyFor } from "./executionPolicy";

// This is a display of evidence, never a send authorization.
export async function reviewLinks(
  ctx: QueryCtx,
  taskId: Id<"tasks">,
  commitmentId: Id<"commitments">,
) {
  const work = await workFor(ctx, taskId);
  if (!work || work.commitmentId !== commitmentId) return null;
  const [caps, decision, meter, pin, row, hand, w] = await Promise.all([
    discovery(ctx, work.spaceId),
    latestDecision(ctx, work._id),
    spending(ctx, commitmentId),
    route(ctx, work),
    ctx.db.get(commitmentId),
    ctx.db.get(work.handoffId),
    ctx.db.get(work.workspaceId),
  ]);
  if (
    !row ||
    !hand ||
    !w ||
    row.workspaceId !== work.workspaceId ||
    row.spaceId !== work.spaceId
  )
    return null;
  const approval = decision?.permission;
  const grant = !decision
    ? "No decision"
    : !approval
      ? "Held"
      : decision.spentAt !== undefined
        ? decision.releasedAt === undefined
          ? "Used"
          : "Released"
        : approval.expires <= Date.now()
          ? "Expired"
          : decision.route !== pin ||
              approval.commitmentRevision !== row.revision ||
              approval.assignmentId !== hand.currentAssignmentId ||
              approval.policyVersion !== executionPolicyFor(w).version
            ? "Superseded"
            : "Recorded";
  return {
    ...caps,
    spaceId: work.spaceId,
    procedure: work.procedure,
    due: work.due,
    grant,
    minor: meter?.minor ?? 0,
    currency: meter?.currency ?? row.terms.budget.currency,
    limit: row.terms.budget.minor,
  };
}
