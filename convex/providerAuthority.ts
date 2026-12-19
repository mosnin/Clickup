import { v } from "convex/values";
import {
  internalMutation,
  type MutationCtx,
  type QueryCtx,
} from "./_generated/server";
import type { Doc, Id } from "./_generated/dataModel";
import { digest } from "./commitmentSupport";
import { envelope } from "./providerSchema";
import { executionPolicyFor } from "./executionPolicy";
import {
  authenticate,
  dispatchHold,
  label,
  natural,
  remember,
  requireThat,
  workFor,
} from "./providerPolicy";

type Work = Doc<"providerWork">;
export function latestDecision(ctx: QueryCtx, id: Id<"providerWork">) {
  return ctx.db
    .query("providerDecisions")
    .withIndex("by_work", (q) => q.eq("workId", id))
    .order("desc")
    .first();
}
export function spending(ctx: QueryCtx, commitmentId: Id<"commitments">) {
  return ctx.db
    .query("providerSpend")
    .withIndex("by_commitment", (q) => q.eq("commitmentId", commitmentId))
    .unique();
}
export async function route(ctx: QueryCtx, work: Work) {
  const links = await Promise.all(
    [work.pipes, work.govern, work.poggle].map((id) => ctx.db.get(id)),
  );
  return digest(links.map((l) => [l?._id, l?.revision, l?.epoch]));
}
const permission = v.object({
  assignmentId: v.id("executionAssignments"),
  principal: v.id("agents"),
  generation: v.number(),
  action: v.string(),
  receiver: v.string(),
  content: v.string(),
  revision: v.number(),
  commitmentRevision: v.number(),
  policyVersion: v.number(),
  expires: v.number(),
  minor: v.number(),
  currency: v.string(),
});
// One monotone decision stream per responsibility. A hold needs no worker
// and remains recordable even after the attempt ends.
export const record = internalMutation({
  args: {
    source: v.object(envelope),
    taskId: v.id("tasks"),
    serial: v.number(),
    mandate: v.string(),
    decision: v.union(
      v.object({ kind: v.literal("hold") }),
      v.object({ kind: v.literal("allow"), permission }),
    ),
  },
  handler: async (ctx, { source, ...input }) => {
    const link = await authenticate(ctx, "govern", source);
    const { taskId, serial, mandate, decision } = input;
    label(mandate);
    natural(serial);
    const work = await workFor(ctx, taskId);
    requireThat(
      work && work.govern === link._id && work.workspaceId === link.workspaceId,
      "No scoped responsibility",
    );
    const hash = digest(input);
    await remember(ctx, link, source.delivery, hash);
    const prev = await latestDecision(ctx, work._id);
    if (prev?.serial === serial) {
      requireThat(prev.hash === hash, "Mandate conflict");
      return prev._id;
    }
    requireThat(!prev || serial > prev.serial, "Stale mandate");
    const fields = {
      workId: work._id,
      serial,
      mandate,
      hash,
      route: await route(ctx, work),
      at: Date.now(),
    };
    if (decision.kind === "hold")
      return ctx.db.insert("providerDecisions", fields);
    const { receiver, content, revision, ...p } = decision.permission;
    label(p.action, 180);
    label(receiver, 180);
    requireThat(content.trim() && content.length <= 65536, "Invalid effect");
    for (const n of [
      revision,
      p.generation,
      p.minor,
      p.expires,
      p.policyVersion,
      p.commitmentRevision,
    ])
      natural(n);
    const [assignment, handoff, row, plan, w] = await Promise.all([
      ctx.db.get(p.assignmentId),
      ctx.db.get(work.handoffId),
      ctx.db.get(work.commitmentId),
      ctx.db.get(work.planId),
      ctx.db.get(work.workspaceId),
    ]);
    requireThat(
      assignment &&
        assignment.taskId === taskId &&
        assignment.agentId === p.principal &&
        assignment.generation === p.generation &&
        handoff?.currentAssignmentId === p.assignmentId &&
        handoff.generation === p.generation &&
        p.expires > Date.now() &&
        w &&
        executionPolicyFor(w).version === p.policyVersion &&
        plan &&
        (plan.contextRevision ?? 0) === revision &&
        row?.revision === p.commitmentRevision &&
        row.terms.budget.currency === p.currency,
      "Stale grant",
    );
    return ctx.db.insert("providerDecisions", {
      ...fields,
      permission: { ...p, intent: digest([receiver, revision, content]) },
    });
  },
});

// Called only inside the same mutation that reserves a new send. No side
// effect or debit on a duplicate. Charge the ceiling conservatively even
// when the receiver cannot yet prove the outcome.
export async function charge(
  ctx: MutationCtx,
  task: Doc<"tasks">,
  plan: Doc<"executionPlans">,
  attempt: Doc<"executionAssignments">,
  args: {
    decisionId?: Id<"providerDecisions">;
    action: string;
    receiver: string;
    revision: number;
    content: string;
  },
) {
  const work = await workFor(ctx, task._id);
  if (!work) {
    requireThat(!args.decisionId, "Unexpected grant");
    return;
  }
  const [hold, decision, currentRoute, w, row, used] = await Promise.all([
    dispatchHold(ctx, task, plan),
    latestDecision(ctx, work._id),
    route(ctx, work),
    ctx.db.get(work.workspaceId),
    ctx.db.get(work.commitmentId),
    spending(ctx, work.commitmentId),
  ]);
  requireThat(!hold, "Required provider unavailable");
  const p = decision?.permission;
  requireThat(
    p &&
      decision &&
      decision._id === args.decisionId &&
      decision.spentAt === undefined &&
      decision.route === currentRoute &&
      w &&
      p.policyVersion === executionPolicyFor(w).version &&
      row &&
      p.commitmentRevision === row.revision &&
      p.assignmentId === attempt._id &&
      p.principal === attempt.agentId &&
      p.generation === attempt.generation &&
      p.expires > Date.now() &&
      p.action === args.action &&
      p.intent === digest([args.receiver, args.revision, args.content]),
    "Fresh matching Govern grant required",
  );
  const minor = (used?.minor ?? 0) + p.minor;
  natural(minor);
  requireThat(
    row.terms.budget.currency === p.currency &&
      (!used || used.currency === p.currency) &&
      minor <= row.terms.budget.minor,
    "Commitment budget exceeded",
  );
  if (used) await ctx.db.patch(used._id, { minor });
  else
    await ctx.db.insert("providerSpend", {
      commitmentId: work.commitmentId,
      minor,
      currency: p.currency,
    });
  await ctx.db.patch(decision._id, { spentAt: Date.now() });
}

// Only observe() calls this, after matching the receiver's durable invalidation
// to an outstanding sequence. Keep spentAt so the grant cannot be reused.
export async function releaseReservation(
  ctx: MutationCtx,
  effect: Doc<"executionEffects">,
) {
  // Local effects and legacy rows have no trustworthy debit pointer. Never
  // infer a refund from the latest decision, which may be for another send.
  if (!effect.decisionId) return;
  const decision = await ctx.db.get(effect.decisionId);
  const p = decision?.permission;
  requireThat(
    decision &&
      p &&
      decision.spentAt !== undefined &&
      decision.releasedAt === undefined &&
      p.assignmentId === effect.assignmentId &&
      p.generation === effect.generation &&
      p.action === effect.action &&
      p.intent === effect.requestDigest,
    "Reservation does not match effect",
  );
  const work = await ctx.db.get(decision.workId);
  requireThat(
    work &&
      work.workspaceId === effect.workspaceId &&
      work.taskId === effect.taskId &&
      work.handoffId === effect.handoffId,
    "Reservation scope mismatch",
  );
  const meter = await spending(ctx, work.commitmentId);
  requireThat(
    meter && meter.currency === p.currency && meter.minor >= p.minor,
    "Reservation balance mismatch",
  );
  const minor = meter.minor - p.minor;
  natural(minor);
  await ctx.db.patch(meter._id, { minor });
  await ctx.db.patch(decision._id, { releasedAt: Date.now() });
}
