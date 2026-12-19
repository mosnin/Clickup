import { dispatchHold } from "./providerPolicy";
import { ConvexError, v } from "convex/values";
import { internalMutation } from "./_generated/server";
import type { MutationCtx, QueryCtx } from "./_generated/server";
import type { Doc, Id } from "./_generated/dataModel";
import { sha256Hex } from "./_agentAuth";
import {
  EXECUTION_ASSIGNMENT_LEASE_MS,
  latestExecutionAssignmentForTask,
} from "./executionLifecycle";

type Handoff = Doc<"executionHandoffs">;
export function forTask(ctx: QueryCtx | MutationCtx, taskId: Id<"tasks">) {
  return ctx.db
    .query("executionHandoffs")
    .withIndex("by_task", (q) => q.eq("taskId", taskId))
    .unique();
}

function digest(parts: string[]) {
  return sha256Hex(JSON.stringify(parts));
}

// The trusted source adapter resolves the workspace and task before this
// boundary. Transport retries, trace IDs and changing workers are not keys.
export async function bind(
  ctx: MutationCtx,
  plan: Doc<"executionPlans">,
  taskId: Id<"tasks">,
  origin: Handoff["origin"],
  content: string,
) {
  const { installation, run, visit, responsibility } = origin;
  const labels = [installation, run, visit, responsibility];
  if (
    labels.some((s) => !s.trim() || s !== s.trim() || s.length > 256) ||
    !content.trim() ||
    content.length > 65536
  )
    throw new ConvexError("Invalid handoff request");
  const key = digest([origin.kind, ...labels]);
  const requestDigest = digest([plan._id, taskId, content]);
  const previous = await ctx.db
    .query("executionHandoffs")
    .withIndex("by_origin", (q) =>
      q.eq("workspaceId", plan.workspaceId).eq("key", key),
    )
    .unique();
  if (previous) {
    if (previous.requestDigest !== requestDigest)
      throw new ConvexError(
        "Handoff conflict: occurrence has different content",
      );
    return { handoff: previous, replayed: true };
  }
  const task = await ctx.db.get(taskId);
  if (
    !task ||
    !plan.tasks.some((m) => m.taskId === taskId && m.listId === task.listId)
  )
    throw new ConvexError("Handoff task is not in the plan");
  if (await forTask(ctx, taskId))
    throw new ConvexError("Task already bound to another occurrence");
  const prior = await latestExecutionAssignmentForTask(ctx, taskId);
  const id = await ctx.db.insert("executionHandoffs", {
    workspaceId: plan.workspaceId,
    planId: plan._id,
    taskId,
    origin,
    key,
    requestDigest,
    dispatcher: "operate",
    dueAt: task.dueDate,
    generation: prior?.generation ?? prior?.attempt ?? 0,
    createdAt: Date.now(),
  });
  return { handoff: (await ctx.db.get(id))!, replayed: false };
}

export const request = internalMutation({
  args: {
    workspaceId: v.id("workspaces"),
    planId: v.id("executionPlans"),
    taskId: v.id("tasks"),
    installation: v.string(),
    run: v.string(),
    visit: v.string(),
    responsibility: v.string(),
    transportId: v.string(),
    content: v.string(),
  },
  handler: async (ctx, args) => {
    const plan = await ctx.db.get(args.planId);
    if (!plan || plan.workspaceId !== args.workspaceId)
      throw new ConvexError("Plan not found");
    const { installation, run, visit, responsibility } = args;
    return bind(
      ctx,
      plan,
      args.taskId,
      { kind: "procedure", installation, run, visit, responsibility },
      args.content,
    );
  },
});

export async function recordAttempt(
  ctx: MutationCtx,
  plan: Doc<"executionPlans">,
  row: Omit<
    Doc<"executionAssignments">,
    "_id" | "_creationTime" | "attempt" | "generation" | "handoffId"
  >,
) {
  const handoff =
    (await forTask(ctx, row.taskId)) ??
    (
      await bind(
        ctx,
        plan,
        row.taskId,
        {
          kind: "plan",
          installation: plan.workspaceId,
          run: plan._id,
          visit: row.taskId,
          responsibility: row.taskRef,
        },
        row.taskRef,
      )
    ).handoff;
  if (handoff.planId !== plan._id || handoff.workspaceId !== plan.workspaceId)
    throw new ConvexError("Handoff belongs to another plan");
  const task = await ctx.db.get(row.taskId);
  if (
    !task ||
    handoff.cancelledAt !== undefined ||
    handoff.reviewRequired ||
    task.executionHoldId ||
    task.executionRecovery === "pending" ||
    (task.executionTargetId && task.executionTargetId !== row.agentId)
  )
    throw new ConvexError("Handoff unavailable");
  const hold = await dispatchHold(ctx, task, plan);
  if (hold) throw new ConvexError(hold);
  if (task.executionRecovery === "queued")
    await ctx.db.patch(task._id, {
      executionRecovery: undefined,
      executionTargetId: undefined,
    });
  // A human decision on a prior run cannot authorize a later attempt.
  const pending = await ctx.db
    .query("pendingEffects")
    .withIndex("by_task_and_state", (q) =>
      q.eq("taskId", row.taskId).eq("state", "pending"),
    )
    .first();
  if (pending)
    await ctx.db.patch(pending._id, {
      state: "superseded",
      decidedAt: Date.now(),
      decisionNote: "New execution attempt",
    });
  if (handoff.generation > 0 && task.requiresApproval)
    await ctx.db.patch(row.taskId, {
      approvedAt: undefined,
      approvedByClerkId: undefined,
      approverIds: undefined,
    });
  const generation = handoff.generation + 1;
  const id = await ctx.db.insert("executionAssignments", {
    ...row,
    planRevision: plan.contextRevision ?? 0,
    handoffId: handoff._id,
    generation,
    attempt: generation,
  });
  await ctx.db.patch(handoff._id, {
    generation,
    currentAssignmentId: id,
    nextReviewAt: row.dispatchedAt + EXECUTION_ASSIGNMENT_LEASE_MS,
    workerId: row.agentId,
  });
  return { id, handoffId: handoff._id, generation };
}

// A worker can reclaim its own failed task within the original wave.
// Give that run a distinct attempt without enqueueing a second notification.
export async function retryFailedClaim(
  ctx: MutationCtx,
  previous: Doc<"executionAssignments">,
) {
  if (previous.status !== "failed")
    throw new ConvexError("Expected failed attempt");
  const plan = await ctx.db.get(previous.planId);
  if (!plan) throw new ConvexError("Plan unavailable");
  const {
    workspaceId,
    planId,
    waveId,
    taskId,
    taskRef,
    agentId,
    delivery,
    contextPacketCount,
    estimatedContextTokens,
    contextVersionFingerprint,
  } = previous;
  return recordAttempt(ctx, plan, {
    workspaceId,
    planId,
    waveId,
    taskId,
    taskRef,
    agentId,
    delivery,
    contextPacketCount,
    estimatedContextTokens,
    contextVersionFingerprint,
    status: "claimed",
    dispatchedAt: Date.now(),
    claimedAt: Date.now(),
  });
}
