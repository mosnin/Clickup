import { ConvexError, v, type Infer } from "convex/values";
import { internalMutation } from "./_generated/server";
import type { MutationCtx } from "./_generated/server";
import type { Doc, Id } from "./_generated/dataModel";
import { agentActor, requireTaskAccessForAgent } from "./_agentAuth";
import { hasCapabilities } from "./capabilities";
import { releaseTaskCore } from "./tasks";
import {
  ACTIVE_EXECUTION_STATUSES,
  executionAssignmentFreshnessAt,
  EXECUTION_ASSIGNMENT_LEASE_MS,
  latestExecutionAssignmentForTask,
} from "./executionLifecycle";
import { dueLookups } from "./executionEffects";

// Administratively requested changes are durable before processing. Workers
// cannot dispatch, claim or send an effect while the decision is pending.
const directive = v.object({
  workspaceId: v.id("workspaces"),
  handoffId: v.id("executionHandoffs"),
  generation: v.number(),
  requestId: v.string(),
  decision: v.union(v.literal("cancel"), v.literal("reassign")),
  to: v.optional(v.id("agents")),
});
type Directive = Infer<typeof directive>;
export const request = internalMutation({
  args: directive,
  handler: queueRecovery,
});
async function queueRecovery(
  ctx: MutationCtx,
  { workspaceId, handoffId, generation, requestId, decision, to }: Directive,
) {
  const row = await ctx.db.get(handoffId);
  if (!row || row.workspaceId !== workspaceId)
    throw new ConvexError("Handoff not found");
  const prior = row.directive;
  if (prior?.requestId === requestId) {
    if (
      prior.decision !== decision ||
      prior.to !== to ||
      prior.generation !== generation
    )
      throw new ConvexError("Recovery request conflict");
    return { replayed: true };
  }
  if (
    !requestId.trim() ||
    requestId.length > 180 ||
    row.generation !== generation ||
    !row.currentAssignmentId ||
    row.cancelledAt !== undefined ||
    (prior && prior.handledAt === undefined)
  )
    throw new ConvexError("Stale or pending recovery");
  const current = await latestExecutionAssignmentForTask(ctx, row.taskId);
  if (
    !current ||
    current._id !== row.currentAssignmentId ||
    current.handoffId !== row._id ||
    current.generation !== generation ||
    !ACTIVE_EXECUTION_STATUSES.has(current.status)
  )
    throw new ConvexError("Stale recovery attempt");
  const task = await ctx.db.get(row.taskId);
  if (!task) throw new ConvexError("Task missing");
  if (decision === "reassign") {
    const target = to && (await ctx.db.get(to));
    if (
      !target ||
      target.parentType !== "workspace" ||
      target.parentId !== workspaceId ||
      target.status !== "active" ||
      target.stopRequestedAt !== undefined ||
      target.role === "readonly" ||
      !hasCapabilities(target.capabilities, task.requiredCapabilities)
    )
      throw new ConvexError("Ineligible replacement");
    await requireTaskAccessForAgent(ctx, task._id, target);
  } else if (to) throw new ConvexError("Unexpected replacement");
  await ctx.db.patch(task._id, { executionRecovery: "pending" });
  await ctx.db.patch(row._id, {
    nextReviewAt: Date.now(),
    directive: {
      requestId,
      decision,
      to,
      generation,
      requestedAt: Date.now(),
    },
  });
  return { replayed: false };
}

// A confirmed human action applies only this handoff. The background sweep
// and this transaction share the same generation checks and release path.
export async function recoverOne(ctx: MutationCtx, input: Directive) {
  const queued = await queueRecovery(ctx, input);
  if (queued.replayed) throw new ConvexError("Recovery request conflict");
  const row = await ctx.db.get(input.handoffId);
  if (!row || (await review(ctx, row, Date.now())) !== input.decision)
    throw new ConvexError("Stale recovery");
}

async function review(
  ctx: MutationCtx,
  row: Doc<"executionHandoffs">,
  now: number,
) {
  const current =
    row.currentAssignmentId && (await ctx.db.get(row.currentAssignmentId));
  const task = await ctx.db.get(row.taskId);
  const action =
    row.directive?.handledAt === undefined ? row.directive : undefined;
  if (
    !current ||
    !task ||
    current.generation !== row.generation ||
    current.handoffId !== row._id ||
    (await latestExecutionAssignmentForTask(ctx, row.taskId))?._id !==
      current._id
  ) {
    await ctx.db.patch(row._id, {
      nextReviewAt: undefined,
      reviewRequired: true,
    });
    return "review";
  }
  const active = ACTIVE_EXECUTION_STATUSES.has(current.status);
  if (!action) {
    if (!active) {
      await ctx.db.patch(row._id, { nextReviewAt: undefined });
      return "terminal";
    }
    const expires =
      executionAssignmentFreshnessAt(current) + EXECUTION_ASSIGNMENT_LEASE_MS;
    if (expires > now) {
      await ctx.db.patch(row._id, { nextReviewAt: expires });
      return "renewed";
    }
  }
  const cause = action?.decision ?? "timeout";
  if (active) {
    await ctx.db.patch(current._id, {
      status: "abandoned",
      error: cause,
      finishedAt: now,
    });
    if (current.runId) {
      const run = await ctx.db.get(current.runId);
      if (
        run?.status === "running" &&
        run.executionAssignmentId === current._id
      )
        await ctx.db.patch(run._id, {
          status: "abandoned",
          finishedAt: now,
          error: cause,
        });
    }
  }
  const worker = await ctx.db.get(current.agentId);
  if (active && worker && task.claimedByActorId === worker._id) {
    await releaseTaskCore(ctx, task._id, agentActor(worker));
    if (worker.currentTaskId === task._id)
      await ctx.db.patch(worker._id, {
        currentTaskId: undefined,
        statusText: undefined,
      });
  }
  // Recovery only returns the task to the authorized planner. It never
  // sends a new wake or clears an unconfirmed external effect.
  await ctx.db.patch(task._id, {
    executionRecovery: cause === "cancel" ? "cancelled" : "queued",
    executionTargetId: action?.to,
  });
  await ctx.db.patch(row._id, {
    nextReviewAt: undefined,
    cancelledAt: cause === "cancel" ? now : undefined,
    directive: action ? { ...action, handledAt: now } : row.directive,
  });
  return cause;
}

export async function processDue(
  ctx: MutationCtx,
  workspaceId: Id<"workspaces">,
  limit: number,
) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 50)
    throw new ConvexError("Invalid recovery limit");
  const now = Date.now();
  const due = await ctx.db
    .query("executionHandoffs")
    .withIndex("by_review", (q) =>
      q
        .eq("workspaceId", workspaceId)
        .gte("nextReviewAt", 0)
        .lte("nextReviewAt", now),
    )
    .take(limit);
  const outcomes = [];
  for (const row of due)
    outcomes.push({ handoffId: row._id, reason: await review(ctx, row, now) });
  // Independent limits prevent a flood in one queue from starving the other.
  const lookups = await dueLookups(ctx, workspaceId, now, limit);
  return { outcomes, lookups };
}

export const sweep = internalMutation({
  args: { workspaceId: v.id("workspaces"), limit: v.optional(v.number()) },
  handler: (ctx, args) => processDue(ctx, args.workspaceId, args.limit ?? 25),
});
