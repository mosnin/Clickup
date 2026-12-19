import { charge, releaseReservation } from "./providerAuthority";
import { ConvexError, v } from "convex/values";
import { internalMutation, internalQuery } from "./_generated/server";
import type { MutationCtx } from "./_generated/server";
import type { Doc, Id } from "./_generated/dataModel";
import {
  requireAgentByKey,
  requireTaskAccessForAgent,
  sha256Hex,
} from "./_agentAuth";
import {
  isExecutionAssignmentStale,
  latestExecutionAssignmentForTask,
} from "./executionLifecycle";
import { requireCurrentContext } from "./contextPackets";
import { requireDecisionImpactsResolved } from "./decisions";
import { requireCurrentPlan } from "./executionAuthority";
import { CLAIM_TTL_MS } from "./tasks";

type Effect = Doc<"executionEffects">;
type Event = Doc<"executionEffectEvents">["event"];
async function history(
  ctx: MutationCtx,
  row: Effect,
  event: Event,
  reference?: string,
  invalidatedSequence?: number,
) {
  await ctx.db.insert("executionEffectEvents", {
    effectId: row._id,
    decisionId: row.decisionId,
    assignmentId: row.assignmentId,
    generation: row.generation,
    sequence: row.sequence,
    event,
    reference,
    invalidatedSequence,
    at: Date.now(),
  });
}

async function active(
  ctx: MutationCtx,
  id: Id<"executionAssignments">,
  generation: number,
) {
  const attempt = await ctx.db.get(id);
  const handoff = attempt?.handoffId && (await ctx.db.get(attempt.handoffId));
  if (
    !attempt ||
    !handoff ||
    handoff.generation !== generation ||
    attempt.generation !== generation ||
    handoff.currentAssignmentId !== id ||
    attempt.status !== "running" ||
    isExecutionAssignmentStale(attempt) ||
    (await latestExecutionAssignmentForTask(ctx, attempt.taskId))?._id !== id
  )
    throw new ConvexError("Stale execution attempt");
  return { attempt, handoff };
}

const fence = {
  assignmentId: v.id("executionAssignments"),
  generation: v.number(),
};

// Internal adapter seam only. The transaction records intent. The caller may
// contact its receiver only on a fresh shouldSend result, using actionKey.
export const begin = internalMutation({
  args: {
    ...fence,
    apiKey: v.string(),
    action: v.string(),
    receiver: v.string(),
    revision: v.number(),
    content: v.string(),
    decisionId: v.optional(v.id("providerDecisions")),
    retryAbsentSequence: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const { attempt, handoff } = await active(
      ctx,
      args.assignmentId,
      args.generation,
    );
    const { agent } = await requireAgentByKey(ctx, args.apiKey);
    if (agent._id !== attempt.agentId) throw new ConvexError("Wrong worker");
    const { task } = await requireTaskAccessForAgent(
      ctx,
      attempt.taskId,
      agent,
    );
    if (
      [args.receiver, args.action].some(
        (s) => !s.trim() || s.trim() !== s || s.length > 180,
      ) ||
      !args.content.trim() ||
      args.content.length > 65536
    )
      throw new ConvexError("Invalid effect intent");
    const actionKey = sha256Hex(
      JSON.stringify([handoff.workspaceId, handoff.key, args.action]),
    );
    const requestDigest = sha256Hex(
      JSON.stringify([args.receiver, args.revision, args.content]),
    );
    const old = await ctx.db
      .query("executionEffects")
      .withIndex("by_action", (q) => q.eq("actionKey", actionKey))
      .unique();
    if (old) {
      if (old.requestDigest !== requestDigest)
        throw new ConvexError("Effect intent conflict");
      if (
        old.state !== "absent" ||
        old.sequence !== args.retryAbsentSequence ||
        old.invalidatedSequence !== old.sequence
      )
        return { effect: old, shouldSend: false };
    } else if (args.retryAbsentSequence !== undefined)
      throw new ConvexError("No confirmed absence");
    if (task.executionRecovery)
      throw new ConvexError("Execution held for recovery");
    // Only a matching, explicitly invalidated sequence passed the checks above.
    if (task.executionHoldId && task.executionHoldId !== old?._id)
      throw new ConvexError("Unresolved external effect");
    // Check authority and the subject again, including when retrying a proven absence.
    await requireAgentByKey(ctx, args.apiKey, "write");
    const plan = await requireCurrentPlan(ctx, task, attempt);
    const status = await ctx.db.get(task.statusId);
    if (
      !status ||
      status.category === "closed" ||
      status.category === "complete" ||
      (plan.contextRevision ?? 0) !== args.revision ||
      task.claimedByActorId !== agent._id ||
      task.claimedAt === undefined ||
      Date.now() - task.claimedAt >= CLAIM_TTL_MS ||
      (task.dueDate !== undefined && task.dueDate <= Date.now())
    )
      throw new ConvexError(
        "Effect requires current authority, claim and revision",
      );
    await requireCurrentContext(ctx, task._id, agent._id);
    await requireDecisionImpactsResolved(ctx, task._id);
    await charge(ctx, task, plan, attempt, args);
    const fields = {
      assignmentId: attempt._id,
      decisionId: args.decisionId,
      generation: args.generation,
      sequence: (old?.sequence ?? 0) + 1,
      state: "awaiting" as const,
      nextCheckAt: Date.now() + 60_000,
    };
    let id: Id<"executionEffects">;
    if (old) {
      id = old._id;
      await ctx.db.patch(id, {
        ...fields,
        reference: undefined,
        invalidatedSequence: undefined,
      });
    } else
      id = await ctx.db.insert("executionEffects", {
        ...fields,
        workspaceId: handoff.workspaceId,
        handoffId: handoff._id,
        taskId: task._id,
        action: args.action,
        actionKey,
        receiver: args.receiver,
        requestDigest,
        revision: args.revision,
        createdAt: Date.now(),
      });
    await ctx.db.patch(task._id, { executionHoldId: id });
    const effect = (await ctx.db.get(id))!;
    await history(ctx, effect, "intended");
    return { effect, shouldSend: true };
  },
});

export const uncertain = internalMutation({
  args: { ...fence, effectId: v.id("executionEffects"), sequence: v.number() },
  handler: async (ctx, args) => {
    await active(ctx, args.assignmentId, args.generation);
    const effect = await ctx.db.get(args.effectId);
    if (
      !effect ||
      effect.assignmentId !== args.assignmentId ||
      effect.sequence !== args.sequence
    )
      throw new ConvexError("Stale execution attempt");
    if (effect.state === "awaiting") {
      await ctx.db.patch(effect._id, {
        state: "unknown",
        nextCheckAt: Date.now(),
      });
      await history(ctx, effect, "unknown");
    }
  },
});

// Once the receiver rules out the first send, the worker might still die
// before recording its replacement. Keep the decision discoverable while
// the same attempt owns the task. This check never grants send authority.
async function awaitingRetry(
  ctx: MutationCtx,
  row: Effect,
  task: Doc<"tasks"> | null,
) {
  if (!task || task.executionRecovery || task.executionHoldId !== row._id)
    return false;
  const current = await latestExecutionAssignmentForTask(ctx, row.taskId);
  return (
    current?._id === row.assignmentId &&
    current.generation === row.generation &&
    current.status === "running" &&
    !isExecutionAssignmentStale(current) &&
    current.agentId === task.claimedByActorId
  );
}

// Only a trusted receiver adapter can supply a verified lookup. A worker
// timeout, cancellation, missing response or HTTP 404 is never that proof.
export const observe = internalMutation({
  args: {
    workspaceId: v.id("workspaces"),
    actionKey: v.string(),
    requestDigest: v.string(),
    receiver: v.string(),
    sequence: v.number(),
    verdict: v.union(v.literal("confirmed"), v.literal("absent")),
    reference: v.string(),
    // A trusted adapter must verify a durable receiver acknowledgment that
    // the original send did not apply AND can no longer be applied.
    invalidatedSequence: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const row = await ctx.db
      .query("executionEffects")
      .withIndex("by_action", (q) => q.eq("actionKey", args.actionKey))
      .unique();
    if (
      !row ||
      row.workspaceId !== args.workspaceId ||
      row.receiver !== args.receiver ||
      row.requestDigest !== args.requestDigest ||
      args.sequence !== row.sequence ||
      !args.reference.trim() ||
      args.reference.length > 256
    )
      throw new ConvexError("Receipt mismatch");
    if (
      args.verdict === "absent"
        ? args.invalidatedSequence !== row.sequence
        : args.invalidatedSequence !== undefined
    )
      throw new ConvexError("Receiver invalidation must match the absent send");
    const state =
      args.verdict === "confirmed" ? ("settled" as const) : ("absent" as const);
    if (row.state === "absent" || row.state === "settled") {
      if (
        row.state !== state ||
        row.reference !== args.reference ||
        row.invalidatedSequence !== args.invalidatedSequence
      )
        throw new ConvexError("Receipt conflict");
      return { state, replayed: true };
    }
    if (state === "settled") {
      const used = await ctx.db
        .query("executionEffects")
        .withIndex("by_receipt", (q) =>
          q
            .eq("workspaceId", row.workspaceId)
            .eq("receiver", row.receiver)
            .eq("reference", args.reference),
        )
        .first();
      if (used) throw new ConvexError("Receipt already bound");
    } else await releaseReservation(ctx, row);
    const task = await ctx.db.get(row.taskId);
    const waiting = state === "absent" && (await awaitingRetry(ctx, row, task));
    if (!waiting && task?.executionHoldId === row._id)
      await ctx.db.patch(task._id, { executionHoldId: undefined });
    await history(
      ctx,
      row,
      args.verdict,
      args.reference,
      args.invalidatedSequence,
    );
    if (state === "settled") await history(ctx, row, "settled", args.reference);
    await ctx.db.patch(row._id, {
      state,
      reference: args.reference,
      invalidatedSequence: args.invalidatedSequence,
      nextCheckAt: waiting ? Date.now() + 60_000 : undefined,
    });
    return { state, replayed: false };
  },
});

export const lookup = internalQuery({
  args: { workspaceId: v.id("workspaces"), actionKey: v.string() },
  handler: async (ctx, args) => {
    const row = await ctx.db
      .query("executionEffects")
      .withIndex("by_action", (q) => q.eq("actionKey", args.actionKey))
      .unique();
    if (row?.workspaceId !== args.workspaceId) return null;
    return row;
  },
});

// A crash after returning a lookup ticket only delays the next read. It
// never authorizes a resend. Receiver observations remain authoritative.
export async function dueLookups(
  ctx: MutationCtx,
  workspaceId: Id<"workspaces">,
  now: number,
  limit: number,
) {
  const rows = await ctx.db
    .query("executionEffects")
    .withIndex("by_check", (q) =>
      q
        .eq("workspaceId", workspaceId)
        .gte("nextCheckAt", 0)
        .lte("nextCheckAt", now),
    )
    .take(limit);
  const lookups = [];
  for (const row of rows) {
    if (row.state === "absent" && row.invalidatedSequence === row.sequence) {
      const task = await ctx.db.get(row.taskId);
      if (!(await awaitingRetry(ctx, row, task))) {
        // The prior send has durably been ruled out. Cancellation or
        // reassignment can end this retry without erasing its evidence.
        if (task?.executionHoldId === row._id)
          await ctx.db.patch(task._id, { executionHoldId: undefined });
        await ctx.db.patch(row._id, { nextCheckAt: undefined });
        continue;
      }
    } else if (row.state !== "unknown" && row.state !== "awaiting") continue;
    if (row.state === "awaiting") await history(ctx, row, "unknown");
    await ctx.db.patch(row._id, {
      state: row.state === "absent" ? "absent" : "unknown",
      nextCheckAt: now + 60_000,
    });
    lookups.push({
      workspaceId,
      receiver: row.receiver,
      actionKey: row.actionKey,
      requestDigest: row.requestDigest,
      sequence: row.sequence,
    });
  }
  return lookups;
}
