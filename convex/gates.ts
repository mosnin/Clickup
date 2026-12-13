// Gates, for people: the column template, votes, verification, verdicts.
// The cores below are shared with the agent API so a person and an agent
// putting evidence forward write the same row through the same checks.
//
// What an agent can do here is deliberately smaller than what a person can:
// it can ask for a gate and put evidence forward, and nothing else. Voting,
// verifying and deciding take a person (src/lib/gate.ts says why).

import { ConvexError, v } from "convex/values";
import { mutation, query } from "./_generated/server";
import type { Doc, Id } from "./_generated/dataModel";
import type { MutationCtx } from "./_generated/server";
import { requireListAccess, requireTaskAccess } from "./_authz";
import type { Actor } from "./_agentAuth";
import { userActor } from "./events";
import { updateTaskCore } from "./tasks";
import {
  emitGateEvent,
  gateActor,
  gatesForTask,
  materialize,
  openGateRow,
  publicGate,
  reconcileStepRun,
  recordDecision,
  resolveGate,
  statusGate,
} from "./_gates";
import {
  EVIDENCE_KINDS,
  canClaim,
  canVerify,
  canVote,
  normalizeGate,
  normalizeGateTemplate,
  type EvidenceKind,
  type Verdict,
} from "../src/lib/gate";

const MAX_NOTE = 500;
const MAX_URL = 2048;

function cleanUrl(url: string | undefined): string | undefined {
  if (url === undefined) return undefined;
  const t = url.trim();
  if (!t) return undefined;
  if (t.length > MAX_URL || !/^https?:\/\//i.test(t)) {
    throw new ConvexError("Evidence links must be http(s) URLs.");
  }
  return t;
}

function cleanNote(note: string | undefined): string | undefined {
  const t = note?.trim();
  return t ? t.slice(0, MAX_NOTE) : undefined;
}

async function gateOrThrow(
  ctx: MutationCtx,
  task: Doc<"tasks">,
  statusId: Id<"listStatuses">,
) {
  const g = await resolveGate(ctx, task, statusId);
  if (!g) throw new ConvexError("There is no gate on that column for this task.");
  if (g.view.decision?.byType === "external") {
    throw new ConvexError("This gate was decided by the app that asked for it.");
  }
  return g;
}

// ── Cores (shared with agentApi) ─────────────────────────────────────────

/**
 * Put evidence forward. Anyone may; whether it counts is decided by who
 * verifies it, never by who claimed it.
 */
export async function claimEvidenceCore(
  ctx: MutationCtx,
  task: Doc<"tasks">,
  args: {
    statusId: Id<"listStatuses">;
    criterionId: string;
    kind: string;
    url?: string;
    note?: string;
    result?: "pass" | "fail";
    invalidates?: Id<"gateEvidence">;
  },
  actor: Actor,
): Promise<Id<"gateEvidence">> {
  if (!(EVIDENCE_KINDS as readonly string[]).includes(args.kind)) {
    throw new ConvexError(`Unknown evidence kind "${args.kind}".`);
  }
  const kind = args.kind as EvidenceKind;
  const allowed = canClaim(gateActor(actor), kind);
  if (!allowed.ok) throw new ConvexError(allowed.reason);
  const g = await gateOrThrow(ctx, task, args.statusId);
  if (g.view.verdict !== undefined) {
    throw new ConvexError(`${g.def.title} is already decided.`);
  }
  const criterion = g.def.criteria.find((c) => c.id === args.criterionId);
  if (!criterion || criterion.kind !== "evidence") {
    throw new ConvexError(
      `${g.def.title} has no evidence criterion "${args.criterionId}". Call read_gate for its criteria.`,
    );
  }
  if (!criterion.accepts.includes(kind)) {
    throw new ConvexError(
      `${criterion.label} accepts ${criterion.accepts.join(", ")}, not ${kind}.`,
    );
  }
  const row = await materialize(ctx, task, g, actor);
  if (args.invalidates !== undefined) {
    const old = await ctx.db.get(args.invalidates);
    if (!old || old.gateId !== row._id || old.criterionId !== criterion.id) {
      throw new ConvexError("You can only replace evidence on the same criterion.");
    }
  }
  const id = await ctx.db.insert("gateEvidence", {
    gateId: row._id,
    taskId: task._id,
    criterionId: criterion.id,
    kind,
    result: args.result ?? "pass",
    byType: actor.type,
    byId: actor.id,
    byName: actor.name,
    invalidates: args.invalidates,
    url: cleanUrl(args.url),
    note: cleanNote(args.note),
    createdAt: Date.now(),
  });
  await ctx.db.patch(row._id, { updatedAt: Date.now() });
  await emitGateEvent(ctx, task, "gate.evidence_attached", actor, {
    gate: g.def.title,
    criterion: criterion.label,
    kind,
  });
  return id;
}

/**
 * Ask for a gate: open the column's own gate for this task, or raise an ad
 * hoc one where the column has none. Raising only ever adds a condition;
 * there is no path here that lowers one.
 */
export async function requestGateCore(
  ctx: MutationCtx,
  task: Doc<"tasks">,
  args: {
    statusId: Id<"listStatuses">;
    title?: string;
    criteria?: unknown;
  },
  actor: Actor,
): Promise<Id<"gates">> {
  const status = await ctx.db.get(args.statusId);
  if (!status || status.listId !== task.listId) {
    throw new ConvexError("statusId must belong to the task's list");
  }
  if (status._id === task.statusId) {
    throw new ConvexError(`The task is already in ${status.name}.`);
  }
  const template = statusGate(status);
  const existing = await openGateRow(ctx, task._id, status._id);
  if (existing?.decision !== undefined) {
    const verdict = (existing.decision as { verdict: Verdict }).verdict;
    if (verdict !== "rework") {
      throw new ConvexError(
        verdict === "go"
          ? "That gate is already passed."
          : "A person decided this gate. Only a person reopens it.",
      );
    }
    // Sent back for rework and now asked for again: a new round.
    await ctx.db.patch(existing._id, { supersededAt: Date.now(), updatedAt: Date.now() });
  } else if (existing) {
    return existing._id;
  }

  const now = Date.now();
  let id: Id<"gates">;
  if (template) {
    if (args.criteria !== undefined) {
      throw new ConvexError(`${status.name} already has a gate. Ask for it without criteria.`);
    }
    id = await ctx.db.insert("gates", {
      taskId: task._id,
      listId: task.listId,
      statusId: status._id,
      fromTemplate: true,
      requestedByType: actor.type,
      requestedById: actor.id,
      createdAt: now,
      updatedAt: now,
    });
  } else {
    // An ad hoc gate is decided by people, whoever raised it: raising a gate
    // and then letting the system open it would be a gate that guards
    // nothing.
    const def = normalizeGateTemplate({
      title: args.title,
      decider: "people",
      criteria: args.criteria,
    });
    if (!def) {
      throw new ConvexError(
        `${status.name} has no gate. To raise one, give a title and 1 to 12 criteria (approvals, evidence, checklist, dependencies).`,
      );
    }
    id = await ctx.db.insert("gates", {
      taskId: task._id,
      listId: task.listId,
      statusId: status._id,
      fromTemplate: false,
      title: def.title,
      decider: def.decider,
      criteria: def.criteria,
      requestedByType: actor.type,
      requestedById: actor.id,
      createdAt: now,
      updatedAt: now,
    });
  }
  const g = await resolveGate(ctx, task, status._id);
  await emitGateEvent(ctx, task, "gate.requested", actor, {
    gate: g?.def.title,
    to: status.name,
  });
  return id;
}

// ── People ───────────────────────────────────────────────────────────────

/** The column's gate: set, replace, or (null) remove. */
export const setStatusGate = mutation({
  args: { statusId: v.id("listStatuses"), gate: v.union(v.any(), v.null()) },
  handler: async (ctx, { statusId, gate }) => {
    const status = await ctx.db.get(statusId);
    if (!status) throw new ConvexError("Status not found");
    await requireListAccess(ctx, status.listId);
    if (gate === null) {
      await ctx.db.patch(statusId, { gate: undefined });
      return;
    }
    const def = normalizeGateTemplate(gate);
    if (!def) {
      throw new ConvexError("A gate needs a title and 1 to 12 criteria.");
    }
    await ctx.db.patch(statusId, { gate: def });
  },
});

export const forTask = query({
  args: { taskId: v.id("tasks") },
  handler: async (ctx, { taskId }) => {
    const { task } = await requireTaskAccess(ctx, taskId);
    const gates = await gatesForTask(ctx, task);
    // The gate the task is standing in is behind it. What matters is ahead.
    return gates.filter((g) => g.status._id !== task.statusId).map(publicGate);
  },
});

/** A person's approval toward an approvals criterion. */
export const vote = mutation({
  args: {
    taskId: v.id("tasks"),
    statusId: v.id("listStatuses"),
    criterionId: v.string(),
    result: v.union(v.literal("pass"), v.literal("fail")),
  },
  handler: async (ctx, args) => {
    const { task, identity } = await requireTaskAccess(ctx, args.taskId);
    const actor = await userActor(ctx, identity.subject);
    const g = await gateOrThrow(ctx, task, args.statusId);
    if (g.view.verdict !== undefined) throw new ConvexError(`${g.def.title} is already decided.`);
    const criterion = g.def.criteria.find((c) => c.id === args.criterionId);
    if (!criterion) throw new ConvexError("No such criterion.");
    const ok = canVote(gateActor(actor), criterion, { authorId: task.createdByClerkId });
    if (!ok.ok) throw new ConvexError(ok.reason);
    const row = await materialize(ctx, task, g, actor);
    await ctx.db.insert("gateEvidence", {
      gateId: row._id,
      taskId: task._id,
      criterionId: criterion.id,
      kind: "approval",
      result: args.result,
      byType: "user",
      byId: actor.id,
      byName: actor.name,
      createdAt: Date.now(),
    });
    await emitGateEvent(ctx, task, "gate.approved", actor, {
      gate: g.def.title,
      criterion: criterion.label,
      result: args.result,
    });
  },
});

/** A person puts evidence forward (a demo, a document, a review). */
export const attach = mutation({
  args: {
    taskId: v.id("tasks"),
    statusId: v.id("listStatuses"),
    criterionId: v.string(),
    kind: v.string(),
    url: v.optional(v.string()),
    note: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const { task, identity } = await requireTaskAccess(ctx, args.taskId);
    const actor = await userActor(ctx, identity.subject);
    await claimEvidenceCore(ctx, task, args, actor);
  },
});

/** A person confirms or rejects evidence somebody else put forward. */
export const verify = mutation({
  args: {
    evidenceId: v.id("gateEvidence"),
    result: v.union(v.literal("pass"), v.literal("fail")),
  },
  handler: async (ctx, { evidenceId, result }) => {
    const claim = await ctx.db.get(evidenceId);
    if (!claim) throw new ConvexError("Evidence not found");
    const { task, identity } = await requireTaskAccess(ctx, claim.taskId);
    const actor = await userActor(ctx, identity.subject);
    const gateRow = await ctx.db.get(claim.gateId);
    if (!gateRow || gateRow.supersededAt !== undefined) {
      throw new ConvexError("That evidence belongs to a gate that is no longer open.");
    }
    const g = await gateOrThrow(ctx, task, gateRow.statusId);
    if (g.view.verdict !== undefined) throw new ConvexError(`${g.def.title} is already decided.`);
    const ok = canVerify(gateActor(actor), {
      id: claim._id,
      criterionId: claim.criterionId,
      kind: claim.kind as EvidenceKind,
      result: claim.result,
      by: { type: claim.byType, id: claim.byId },
      at: claim.createdAt,
      verifies: claim.verifies,
    });
    if (!ok.ok) throw new ConvexError(ok.reason);
    await ctx.db.insert("gateEvidence", {
      gateId: claim.gateId,
      taskId: claim.taskId,
      criterionId: claim.criterionId,
      kind: claim.kind,
      result,
      byType: "user",
      byId: actor.id,
      byName: actor.name,
      verifies: claim._id,
      createdAt: Date.now(),
    });
    await emitGateEvent(ctx, task, "gate.verified", actor, {
      gate: g.def.title,
      kind: claim.kind,
      result,
    });
  },
});

/**
 * Record a verdict. Go moves the task through, as the person who said it;
 * going past unmet criteria needs a reason, and the record names them.
 */
export const decide = mutation({
  args: {
    taskId: v.id("tasks"),
    statusId: v.id("listStatuses"),
    verdict: v.union(v.literal("go"), v.literal("hold"), v.literal("stop"), v.literal("rework")),
    note: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const { task, identity } = await requireTaskAccess(ctx, args.taskId);
    const actor = await userActor(ctx, identity.subject);
    const g = await gateOrThrow(ctx, task, args.statusId);
    const note = cleanNote(args.note);
    await recordDecision(ctx, task, g, actor, args.verdict, note ? { note } : undefined);
    if (args.verdict === "go" && task.statusId !== args.statusId) {
      await updateTaskCore(ctx, { taskId: task._id, statusId: args.statusId }, actor);
    }
  },
});

/** Take down a gate somebody raised on one task. A column's own gate stays. */
export const withdraw = mutation({
  args: { gateId: v.id("gates") },
  handler: async (ctx, { gateId }) => {
    const row = await ctx.db.get(gateId);
    if (!row || row.supersededAt !== undefined) return;
    const { task, identity } = await requireTaskAccess(ctx, row.taskId);
    if (row.fromTemplate) {
      throw new ConvexError("This is the column's gate. Change it from the column.");
    }
    if (row.decision !== undefined) throw new ConvexError("A decided gate stays on the record.");
    // A process step's sign-off is the definition's, not the requester's to
    // take down: without it the step would count as done unsigned.
    if (task.stepGateStatusId === row.statusId) {
      throw new ConvexError("This is the process step's sign-off. It stays until a person decides it.");
    }
    const actor = await userActor(ctx, identity.subject);
    await ctx.db.patch(gateId, { supersededAt: Date.now(), updatedAt: Date.now() });
    await reconcileStepRun(ctx, task._id, actor);
    await emitGateEvent(ctx, task, "gate.withdrawn", actor, {
      gate: normalizeGate({ title: row.title, decider: row.decider, criteria: row.criteria })?.title,
    });
  },
});
