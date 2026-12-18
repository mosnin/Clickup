import { ConvexError } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import type { MutationCtx } from "./_generated/server";
import { type Actor, requireListAccessForAgent } from "./_agentAuth";
import { hasCapabilities } from "./capabilities";
import { requireCurrentContext } from "./contextPackets";
import { requireDecisionImpactsResolved } from "./decisions";
import { executionPolicyFor, planAuthorization } from "./executionPolicy";
import {
  ACTIVE_EXECUTION_STATUSES,
  isExecutionAssignmentStale,
  latestExecutionAssignmentForTask,
} from "./executionLifecycle";

export type Evidence = { runId?: Id<"agentRuns">; generation?: number };

export async function requireCurrentPlan(
  ctx: MutationCtx,
  task: Doc<"tasks">,
  current: Doc<"executionAssignments">,
) {
  const [agent, plan, workspace, handoff] = await Promise.all([
    ctx.db.get(current.agentId),
    ctx.db.get(current.planId),
    ctx.db.get(current.workspaceId),
    current.handoffId ? ctx.db.get(current.handoffId) : null,
  ]);
  if (
    !agent ||
    agent.status !== "active" ||
    agent.stopRequestedAt !== undefined ||
    agent.role === "readonly" ||
    agent.parentType !== "workspace" ||
    agent.parentId !== current.workspaceId ||
    !task.assigneeClerkIds.includes(agent._id) ||
    !hasCapabilities(agent.capabilities, task.requiredCapabilities) ||
    !workspace ||
    workspace.suspendedAt !== undefined ||
    !plan ||
    plan.workspaceId !== workspace._id ||
    !planAuthorization(plan, executionPolicyFor(workspace)).authorized ||
    (current.planRevision ?? 0) !== (plan.contextRevision ?? 0) ||
    !plan.tasks.some(
      (t) => t.taskId === task._id && t.listId === task.listId,
    ) ||
    !handoff ||
    handoff.taskId !== task._id ||
    handoff.planId !== plan._id ||
    handoff.workspaceId !== workspace._id ||
    handoff.currentAssignmentId !== current._id ||
    handoff.generation !== current.generation ||
    handoff.cancelledAt !== undefined ||
    handoff.reviewRequired ||
    (task.claimedByActorId !== undefined && task.claimedByActorId !== agent._id) ||
    task.thrashHeldAt !== undefined
  )
    throw new ConvexError(
      "Current plan authority, ownership or revision changed",
    );
  await requireListAccessForAgent(ctx, task.listId, agent);
  return plan;
}

// A task ID and agent ID survive a retry. The run ID names the attempt
// that produced the result. Never infer a replacement ID from the latest row.
export async function requireExecutionWrite(
  ctx: MutationCtx,
  task: Doc<"tasks">,
  actor: Actor,
  kind: "finish" | "edit" | "release" | "start" | "delete",
  evidence: Evidence = {},
) {
  if (task.executionHoldId && kind !== "release")
    throw new ConvexError("Unresolved external effect");
  if (
    task.executionRecovery &&
    (actor.type !== "user" || task.executionRecovery === "pending")
  )
    throw new ConvexError("Execution held for recovery");
  if (actor.type !== "agent") return;
  const current = await latestExecutionAssignmentForTask(ctx, task._id);
  if (!current?.handoffId) {
    if (evidence.generation !== undefined)
      throw new ConvexError("No current attempt");
    if (evidence.runId !== undefined) {
      const run = await ctx.db.get(evidence.runId);
      if (
        !run ||
        run.taskId !== task._id ||
        run.agentId !== actor.id ||
        run.executionAssignmentId ||
        (kind === "finish" && run.status !== "succeeded")
      )
        throw new ConvexError("Run does not match this task");
    }
    return;
  }
  if (current.agentId !== actor.id)
    throw new ConvexError("Task reserved for another worker");
  const retry = (current.generation ?? 0) > 1;
  const { runId, generation } = evidence;
  if (generation !== undefined && generation !== current.generation)
    throw new ConvexError("Stale attempt generation");
  if (kind === "release" && runId === undefined) {
    if (retry && generation === undefined)
      throw new ConvexError("Supply the current run or attempt generation");
    return;
  }
  if (kind === "start") {
    if (
      !ACTIVE_EXECUTION_STATUSES.has(current.status) ||
      isExecutionAssignmentStale(current)
    )
      throw new ConvexError("No active execution attempt");
  } else if (kind === "finish" || runId !== undefined || retry) {
    if (!runId && retry)
      throw new ConvexError("Supply the current run ID for this attempt");
    const id = runId ?? current.runId;
    const run = id && (await ctx.db.get(id));
    if (
      !run ||
      run._id !== current.runId ||
      run.executionAssignmentId !== current._id ||
      run.agentId !== current.agentId ||
      run.taskId !== task._id ||
      (kind !== "release" &&
        !(run.status === "succeeded" && current.status === "succeeded") &&
        !(
          kind !== "finish" &&
          run.status === "running" &&
          current.status === "running" &&
          !isExecutionAssignmentStale(current)
        ))
    )
      throw new ConvexError(
        "This operation requires a current run with the expected result",
      );
    if (kind === "release") return;
  }
  await requireCurrentPlan(ctx, task, current);
  if (kind === "finish") {
    await requireCurrentContext(ctx, task._id, current.agentId);
    await requireDecisionImpactsResolved(ctx, task._id);
  }
  return current;
}
