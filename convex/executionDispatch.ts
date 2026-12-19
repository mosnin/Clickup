import { matchWave, type Choice } from "./allocation";
import { dispatchHold } from "./providerPolicy";
import { ConvexError, v } from "convex/values";
import { query } from "./_generated/server";
import type { Doc, Id } from "./_generated/dataModel";
import type { MutationCtx, QueryCtx } from "./_generated/server";
import { agentCanTouchList, sha256Hex } from "./_agentAuth";
import { canAccessSpace, requireIdentity } from "./_authz";
import { hasCapabilities } from "./capabilities";
import { contextLoadFromPackets, listPacketsForTask } from "./contextPackets";
import { executionPlanSummary } from "./executionPlans";
import {
  executionPolicyFor,
  planAuthorization,
} from "./executionPolicy";
import { CLAIM_TTL_MS } from "./tasks";
import {
  ACTIVE_EXECUTION_STATUSES,
  EXECUTION_ASSIGNMENT_LEASE_MS,
  executionAssignmentFreshnessAt,
  isExecutionAssignmentStale,
  latestExecutionAssignmentForTask,
  type ExecutionAssignmentStatus,
} from "./executionLifecycle";

export const DISPATCH_LEASE_MS = EXECUTION_ASSIGNMENT_LEASE_MS;

type ReadCtx = QueryCtx | MutationCtx;

async function requireHumanPlanAccess(
  ctx: QueryCtx,
  plan: Doc<"executionPlans">,
) {
  const identity = await requireIdentity(ctx);
  const membership = await ctx.db
    .query("memberships")
    .withIndex("by_user_and_workspace", (q) =>
      q
        .eq("userClerkId", identity.subject)
        .eq("workspaceId", plan.workspaceId),
    )
    .unique();
  if (!membership) throw new ConvexError("Forbidden");
  const space = await ctx.db.get(plan.spaceId);
  if (!space || !(await canAccessSpace(ctx, space, identity))) {
    throw new ConvexError("Forbidden");
  }
}

async function isTaskComplete(
  ctx: ReadCtx,
  task: Doc<"tasks">,
  statusCache: Map<string, boolean>,
) {
  const cached = statusCache.get(task.statusId);
  if (cached !== undefined) return cached;
  const status = await ctx.db.get(task.statusId);
  const complete =
    status?.category === "complete" || status?.category === "closed";
  statusCache.set(task.statusId, complete);
  return complete;
}

async function contextLoadForTask(
  ctx: ReadCtx,
  taskId: Id<"tasks">,
) {
  // The computation moved to contextPackets.ts so the pull path
  // (get_task_context) answers with the same numbers and the same fingerprint.
  // Two implementations of "has the context moved" is two answers.
  return contextLoadFromPackets(await listPacketsForTask(ctx, taskId));
}

// Only waves predating lifecycle receipts need this fallback. Readiness
// already has the daily window. Pull and claim need just the lease window.
function freshWaveOwners(waves: Doc<"executionWaves">[], now: number) {
  const owners = new Map<Id<"tasks">, Id<"agents">>();
  // Callers supply oldest first, so a later wave supersedes an earlier one.
  for (const wave of waves) {
    if (now - wave.createdAt >= DISPATCH_LEASE_MS) continue;
    for (const { taskId, agentId } of wave.assignments)
      owners.set(taskId, agentId);
  }
  return owners;
}

// An unclaimed dispatch already reserves a slot. Read the same indexed
// ranges inside claim and dispatch mutations so a competing admission writes
// into their read set. The currentTaskId presence hint can outlive a release.
export async function agentTaskLoad(
  ctx: ReadCtx,
  agent: Doc<"agents">,
  now: number,
  statusCache = new Map<string, boolean>(),
  waveOwners?: ReturnType<typeof freshWaveOwners>,
) {
  const occupied = new Set<Id<"tasks">>();
  const pending = new Set<Id<"tasks">>();
  const claims = await ctx.db
    .query("tasks")
    .withIndex("by_claimed", (q) => q.eq("claimedByActorId", agent._id))
    .collect();
  for (const task of claims) {
    if (task.claimedAt === undefined || now - task.claimedAt >= CLAIM_TTL_MS)
      continue;
    if (!(await isTaskComplete(ctx, task, statusCache))) occupied.add(task._id);
  }

  if (agent.parentType === "workspace") {
    const workspaceId = agent.parentId as Id<"workspaces">;
    waveOwners ??= freshWaveOwners(
      await ctx.db
        .query("executionWaves")
        .withIndex("by_workspace", (q) =>
          q
            .eq("workspaceId", workspaceId)
            .gt("createdAt", now - DISPATCH_LEASE_MS),
        )
        .collect(),
      now,
    );
    for (const status of ACTIVE_EXECUTION_STATUSES) {
      const attempts = ctx.db
        .query("executionAssignments")
        .withIndex("by_workspace_agent_status", (q) =>
          q
            .eq("workspaceId", workspaceId)
            .eq("agentId", agent._id)
            .eq("status", status),
        );
      for await (const attempt of attempts) {
        const id = attempt.taskId;
        if (occupied.has(id) || isExecutionAssignmentStale(attempt, now))
          continue;
        // A newer terminal attempt wins over an older unreconciled one.
        if (
          (await latestExecutionAssignmentForTask(ctx, id))?._id !== attempt._id
        )
          continue;
        const task = await ctx.db.get(id);
        if (!task || (await isTaskComplete(ctx, task, statusCache))) continue;
        occupied.add(id);
        if (status === "dispatched") pending.add(id);
      }
    }
    for (const [id, owner] of waveOwners) {
      if (owner !== agent._id || occupied.has(id)) continue;
      // A terminal or expired receipt must never be revived by its wave.
      if (await latestExecutionAssignmentForTask(ctx, id)) continue;
      const task = await ctx.db.get(id);
      if (!task || (await isTaskComplete(ctx, task, statusCache))) continue;
      occupied.add(id);
      pending.add(id);
    }
  }
  return { occupied, pending, waveOwners };
}

const WAVE_LIMIT = 1_000;
const HORIZON_HOURS = 24;

export async function executionReadinessCore(
  ctx: ReadCtx,
  plan: Doc<"executionPlans">,
  allowedAgentIds?: Set<string>,
) {
  const now = Date.now();
  const workspace = await ctx.db.get(plan.workspaceId);
  if (!workspace) throw new ConvexError("Workspace not found");
  const executionPolicy = executionPolicyFor(workspace);
  const authorization = planAuthorization(plan, executionPolicy);
  const waves = await ctx.db
    .query("executionWaves")
    .withIndex("by_plan", (q) => q.eq("planId", plan._id))
    .order("desc")
    .take(10);
  const recentWorkspaceWaves = await ctx.db
    .query("executionWaves")
    .withIndex("by_workspace", (q) =>
      q
        .eq("workspaceId", plan.workspaceId)
        .gte("createdAt", now - HORIZON_HOURS * 60 * 60 * 1_000),
    )
    .take(WAVE_LIMIT + 1);
  const waveCoverage = {
    horizonHours: HORIZON_HOURS,
    limit: WAVE_LIMIT,
    observed: recentWorkspaceWaves.length,
    truncated: recentWorkspaceWaves.length > WAVE_LIMIT,
  };
  const tasksDispatchedLast24Hours = recentWorkspaceWaves.reduce(
    (total, wave) => total + wave.assignments.length,
    0,
  );
  const policyCapacityRemaining = Math.max(
    0,
    executionPolicy.dailyTaskLimit - tasksDispatchedLast24Hours,
  );
  const waveOwners = freshWaveOwners(recentWorkspaceWaves, now);

  const agents = (
    await ctx.db
      .query("agents")
      .withIndex("by_parent", (q) =>
        q.eq("parentType", "workspace").eq("parentId", plan.workspaceId),
      )
      .collect()
  ).filter(
    (agent) =>
      agent.status === "active" &&
      agent.stopRequestedAt === undefined &&
      (agent.role ?? "member") === "member" &&
      (allowedAgentIds === undefined || allowedAgentIds.has(agent._id)),
  );

  const statusCache = new Map<string, boolean>();
  const activeTaskIdsByAgent = new Map<Id<"agents">, Set<Id<"tasks">>>();
  for (const agent of agents) {
    const { occupied } = await agentTaskLoad(
      ctx,
      agent,
      now,
      statusCache,
      waveOwners,
    );
    activeTaskIdsByAgent.set(agent._id, occupied);
  }

  const agentRows = agents.map((agent) => {
    const activeLoad = activeTaskIdsByAgent.get(agent._id)?.size ?? 0;
    const maxConcurrentTasks = agent.maxConcurrentTasks ?? 1;
    return {
      doc: agent,
      agentId: agent._id,
      name: agent.name,
      capabilities: agent.capabilities ?? [],
      maxConcurrentTasks,
      activeLoad,
      availableSlots: Math.max(0, maxConcurrentTasks - activeLoad),
      notifyConfigured: agent.notifyUrl !== undefined,
      allowedListIds: agent.allowedListIds,
    };
  });
  const plannedLoad = new Map(
    agentRows.map((agent) => [agent.agentId as string, agent.activeLoad]),
  );

  const recommendations: {
    taskId: Id<"tasks">;
    taskRef: string;
    title: string;
    listId: Id<"lists">;
    requiredCapabilities: string[];
    recommendedAgentId: Id<"agents">;
    recommendedAgentName: string;
    notifyConfigured: boolean;
    contextPacketCount: number;
    contextCharacterCount: number;
    estimatedContextTokens: number;
    contextVersionFingerprint: string;
    contextPackets: Array<{
      packetId: Id<"contextPackets">;
      title: string;
      version: number;
      updatedAt: number;
      characterCount: number;
    }>;
  }[] = [];
  const skipped: { taskRef: string; reason: string }[] = [];
  const alternatives: Choice[] = [];
  const attempts = new Map<string, string>();

  for (const manifestTask of plan.tasks) {
    const task = await ctx.db.get(manifestTask.taskId);
    if (!task) {
      skipped.push({ taskRef: manifestTask.ref, reason: "artifact_missing" });
      continue;
    }
    if (await isTaskComplete(ctx, task, statusCache)) {
      skipped.push({ taskRef: manifestTask.ref, reason: "complete" });
      continue;
    }
    if (task.executionRecovery==="cancelled" || task.executionRecovery==="pending"){
      skipped.push({taskRef:manifestTask.ref,reason:"recovery_"+task.executionRecovery});
      continue;
    }
    if (task.executionHoldId) {
      skipped.push({ taskRef: manifestTask.ref, reason: "awaiting_receipt" });
      continue;
    }
    const providerHold = await dispatchHold(ctx, task, plan);
    if (providerHold) {
      skipped.push({ taskRef: manifestTask.ref, reason: providerHold });
      continue;
    }
    let blocked = false;
    for (const blockerId of task.blockedByTaskIds ?? []) {
      const blocker = await ctx.db.get(blockerId);
      if (
        blocker &&
        !(await isTaskComplete(ctx, blocker, statusCache))
      ) {
        blocked = true;
        break;
      }
    }
    if (blocked) {
      skipped.push({
        taskRef: manifestTask.ref,
        reason: "dependency_blocked",
      });
      continue;
    }
    if (
      task.claimedByActorId &&
      task.claimedAt !== undefined &&
      now - task.claimedAt < CLAIM_TTL_MS
    ) {
      skipped.push({ taskRef: manifestTask.ref, reason: "already_claimed" });
      continue;
    }
    const latestAssignment = await latestExecutionAssignmentForTask(
      ctx,
      task._id,
    );
    if (latestAssignment) attempts.set(task._id, latestAssignment._id);
    if (
      latestAssignment &&
      ACTIVE_EXECUTION_STATUSES.has(latestAssignment.status)
    ) {
      const freshness = executionAssignmentFreshnessAt(latestAssignment);
      if (now - freshness < DISPATCH_LEASE_MS) {
        skipped.push({
          taskRef: manifestTask.ref,
          reason:
            latestAssignment.status === "dispatched"
              ? "assignment_dispatched"
              : `assignment_${latestAssignment.status}`,
        });
        continue;
      }
    }
    if (!latestAssignment && waveOwners.has(task._id)) {
      skipped.push({ taskRef: manifestTask.ref, reason: "dispatch_lease" });
      continue;
    }

    // A full workspace budget cannot be fixed by changing worker.
    if (policyCapacityRemaining === 0) {
      skipped.push({ taskRef: manifestTask.ref, reason: "policy_limit" });
      continue;
    }

    const eligible = agentRows
      .filter(agent=>!task.executionTargetId || task.executionTargetId===agent.agentId)
      .filter((agent) => agentCanTouchList(agent.doc, task.listId))
      .filter((agent) =>
        hasCapabilities(
          agent.capabilities,
          task.requiredCapabilities,
        ),
      );
    alternatives.push({
      taskRef: manifestTask.ref,
      options: eligible
        .filter((a) => a.availableSlots > 0)
        .sort((a, b) =>
          Number(task.assigneeClerkIds.includes(b.agentId)) -
            Number(task.assigneeClerkIds.includes(a.agentId)) ||
          a.activeLoad - b.activeLoad ||
          a.name.localeCompare(b.name) ||
          a.agentId.localeCompare(b.agentId)
        )
        .map((a) => a.agentId),
    });
    const compatible = eligible
      .filter(
        (agent) =>
          (plannedLoad.get(agent.agentId) ?? 0) <
          agent.maxConcurrentTasks,
      )
      .sort((a, b) => {
        const aAssigned = task.assigneeClerkIds.includes(a.agentId) ? 0 : 1;
        const bAssigned = task.assigneeClerkIds.includes(b.agentId) ? 0 : 1;
        if (aAssigned !== bAssigned) return aAssigned - bAssigned;
        const loadDelta =
          (plannedLoad.get(a.agentId) ?? 0) -
          (plannedLoad.get(b.agentId) ?? 0);
        if (loadDelta !== 0) return loadDelta;
        return a.name.localeCompare(b.name);
      });
    const chosen = compatible[0];
    if (!chosen) {
      const capabilityMatchExists = agentRows.some(
        (agent) =>
          agentCanTouchList(agent.doc, task.listId) &&
          hasCapabilities(
            agent.capabilities,
            task.requiredCapabilities,
          ),
      );
      skipped.push({
        taskRef: manifestTask.ref,
        reason: capabilityMatchExists ? "capacity_exhausted" : "capability_gap",
      });
      continue;
    }
    plannedLoad.set(
      chosen.agentId,
      (plannedLoad.get(chosen.agentId) ?? 0) + 1,
    );
    const contextLoad = await contextLoadForTask(ctx, task._id);
    recommendations.push({
      taskId: task._id,
      taskRef: manifestTask.ref,
      title: task.title,
      listId: task.listId,
      requiredCapabilities: task.requiredCapabilities ?? [],
      recommendedAgentId: chosen.agentId,
      recommendedAgentName: chosen.name,
      notifyConfigured: chosen.notifyConfigured,
      ...contextLoad,
    });
  }

  const wavePolicyCapacity = Math.min(
    executionPolicy.maxTasksPerWave,
    policyCapacityRemaining,
  );
  const policyLimited = recommendations.splice(wavePolicyCapacity);
  for (const recommendation of policyLimited) {
    skipped.push({
      taskRef: recommendation.taskRef,
      reason: "policy_limit",
    });
  }

  // A clipped lookback cannot prove availability. Do not issue comparative
  // advice for an incomplete snapshot or change the dispatch token.
  const incomplete =
    waveCoverage.truncated ||
    skipped.some((s) => s.reason === "artifact_missing");
  const pairs = incomplete
    ? null
    : matchWave(
        alternatives,
        new Map(agentRows.map((a) => [a.agentId, a.availableSlots])),
        wavePolicyCapacity,
      );
  const allocation = pairs === null ? null : {
    mode: "shadow" as const,
    considered: alternatives.length,
    ordered: recommendations.length,
    matched: pairs.length,
    pairs,
  };

  // Bind the preview to decisions, never the wall clock, poll counters
  // or unrelated worker activity. Dispatch always recomputes it.
  const previewId = sha256Hex(JSON.stringify([
    plan._id, plan.contextRevision ?? 0, executionPolicy.version,
    authorization.authorized, authorization.source, policyCapacityRemaining,
    recommendations.map(r => [r.taskId, r.listId, r.recommendedAgentId,
      r.requiredCapabilities, r.contextVersionFingerprint, attempts.get(r.taskId)]),
  ]));
  return {
    previewId,
    allocation,
    plan: executionPlanSummary(plan),
    dispatchAuthorized: authorization.authorized,
    authorization,
    executionPolicy,
    waveCoverage,
    tasksDispatchedLast24Hours,
    policyCapacityRemaining,
    openQuestions: plan.openQuestions,
    requiresOpenQuestionDisposition: plan.openQuestions.length > 0,
    agents: agentRows.map(
      ({ allowedListIds: _allowed, doc: _doc, ...agent }) => agent,
    ),
    recommendations,
    skipped,
    leaseMinutes: DISPATCH_LEASE_MS / 60_000,
    waves: waves
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, 10)
      .map((wave) => ({
        waveId: wave._id,
        assignmentCount: wave.assignments.length,
        pollRequiredCount: wave.assignments.filter(
          (assignment) => assignment.delivery === "poll_required",
        ).length,
        openQuestionDisposition: wave.openQuestionDisposition,
        createdByAgentId: wave.createdByAgentId,
        createdAt: wave.createdAt,
      })),
  };
}

export async function executionControlCore(
  ctx: ReadCtx,
  plan: Doc<"executionPlans">,
) {
  const rows = await ctx.db
    .query("executionAssignments")
    .withIndex("by_plan", (q) => q.eq("planId", plan._id))
    .order("desc")
    .take(100);
  const counts: Record<ExecutionAssignmentStatus, number> = {
    dispatched: 0,
    claimed: 0,
    running: 0,
    succeeded: 0,
    failed: 0,
    abandoned: 0,
  };
  let staleCount = 0;
  const now = Date.now();
  for (const row of rows) {
    if (isExecutionAssignmentStale(row, now)) {
      staleCount += 1;
    } else {
      counts[row.status] += 1;
    }
  }
  const assignments = [];
  for (const row of rows.slice(0, 25)) {
    const [task, agent, contextLoad, pingDelivery] = await Promise.all([
      ctx.db.get(row.taskId),
      ctx.db.get(row.agentId),
      contextLoadForTask(ctx, row.taskId),
      ctx.db
        .query("agentPingDeliveries")
        .withIndex("by_execution_assignment", (q) =>
          q.eq("executionAssignmentId", row._id),
        )
        .unique(),
    ]);
    const stale = isExecutionAssignmentStale(row, now);
    const freshnessAt = executionAssignmentFreshnessAt(row);
    assignments.push({
      assignmentId: row._id,
      handoffId: row.handoffId,
      generation: row.generation,
      awaitingReceipt: Boolean(task?.executionHoldId),
      recovery: task?.executionRecovery,
      replacementId: task?.executionTargetId,
      waveId: row.waveId,
      taskId: row.taskId,
      taskRef: row.taskRef,
      taskTitle: task?.title ?? "Deleted task",
      agentId: row.agentId,
      agentName: agent?.name ?? "Deleted agent",
      delivery: row.delivery,
      deliveryStatus:
        row.delivery === "poll_required"
          ? ("poll_required" as const)
          : pingDelivery?.status ?? ("unknown" as const),
      deliveryAttempts: pingDelivery?.attempts ?? 0,
      deliveryResponseStatus: pingDelivery?.responseStatus,
      deliveryLastError: pingDelivery?.lastError,
      deliveredAt:
        pingDelivery?.status === "delivered"
          ? pingDelivery.completedAt
          : undefined,
      acknowledgedAt: pingDelivery?.acknowledgedAt,
      contextPacketCount: row.contextPacketCount,
      estimatedContextTokens: row.estimatedContextTokens,
      contextVersionFingerprint: row.contextVersionFingerprint,
      currentContextPacketCount: contextLoad.contextPacketCount,
      currentEstimatedContextTokens: contextLoad.estimatedContextTokens,
      currentContextVersionFingerprint:
        contextLoad.contextVersionFingerprint,
      contextDrifted:
        row.contextVersionFingerprint !== undefined &&
        row.contextVersionFingerprint !==
          contextLoad.contextVersionFingerprint,
      status: stale ? ("stale" as const) : row.status,
      recordedStatus: row.status,
      stale,
      staleSinceAt: stale
        ? freshnessAt + EXECUTION_ASSIGNMENT_LEASE_MS
        : undefined,
      attempt: row.attempt,
      runId: row.runId,
      dispatchedAt: row.dispatchedAt,
      claimedAt: row.claimedAt,
      startedAt: row.startedAt,
      lastHeartbeatAt: row.lastHeartbeatAt,
      finishedAt: row.finishedAt,
      summary: row.summary,
      error: row.error,
      links: row.links ?? [],
      retryable:
        stale || row.status === "failed" || row.status === "abandoned",
    });
  }
  return {
    plan: executionPlanSummary(plan),
    counts,
    staleCount,
    assignmentCount: rows.length,
    assignments,
  };
}

export const readiness = query({
  args: { planId: v.id("executionPlans") },
  handler: async (ctx, { planId }) => {
    const plan = await ctx.db.get(planId);
    if (!plan) return null;
    await requireHumanPlanAccess(ctx, plan);
    return await executionReadinessCore(ctx, plan);
  },
});

export const control = query({
  args: { planId: v.id("executionPlans") },
  handler: async (ctx, { planId }) => {
    const plan = await ctx.db.get(planId);
    if (!plan) return null;
    await requireHumanPlanAccess(ctx, plan);
    return await executionControlCore(ctx, plan);
  },
});
