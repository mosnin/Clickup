import { reviewLinks } from "./providerView";
import { forTask } from "./executionHandoffs";
import {
  ACTIVE_EXECUTION_STATUSES,
  latestExecutionAssignmentForTask,
} from "./executionLifecycle";
import { recoverOne } from "./executionRecovery";
import { hasCapabilities } from "./capabilities";
import { agentCanTouchList } from "./_agentAuth";

import { ConvexError, v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import { mutation, query, type QueryCtx } from "./_generated/server";
import { digest } from "./commitmentSupport";
import { read, scope, settings, snapshot, writable } from "./commitments";
import { project } from "./commitmentStatus";
import { getSpaceForList } from "./_authz";
import { agentTaskLoad } from "./executionDispatch";

type Row = Doc<"commitments">;
type State = Awaited<ReturnType<typeof project>>;
const tick = { spaceId: v.id("spaces"), minute: v.number() };
async function visible(ctx: QueryCtx, id: Id<"spaces">) {
  try {
    return await scope(ctx, id);
  } catch (err) {
    if (err instanceof ConvexError) return null;
    throw err;
  }
}
async function location(ctx: QueryCtx, row: Row, taskId: Id<"tasks">) {
  const task = await ctx.db.get(taskId),
    list = task && (await ctx.db.get(task.listId));
  if (!task || !list || (await getSpaceForList(ctx, list))?._id !== row.spaceId)
    return null;
  if (row.source.kind === "plan") {
    const plan = await ctx.db.get(row.source.id);
    if (
      !plan ||
      plan.spaceId !== row.spaceId ||
      plan.workspaceId !== row.workspaceId ||
      !plan.tasks.some((t) => t.taskId === taskId && t.listId === task.listId)
    )
      return null;
  } else if (task._id !== row.source.id) return null;
  return task;
}
function decisionFor(state: State) {
  if (state.acceptance === "accepted") return null;
  if (state.ready) return "Accept work";
  if (
    state.requirements.some((r) => !r.blocker && r.verification === "pending")
  )
    return "Review evidence";
  if (state.verification !== "pending") return "Inspect review";
  return null;
}
// Compute conditions from the same evidence used at acceptance. Only the
// operator's response is stored. Resolved conditions disappear without a job.
const policies = {
  provider: [
    "stop",
    "Provider evidence required",
    "Inspect the check and its provider connection",
    "A current Poggle pass and an independent review are required",
  ],
  receipt: [
    "stop",
    "Receipt unresolved",
    "Inspect the receiver record",
    "Receiver confirms completion or nonexecution",
  ],
  dispute: [
    "stop",
    "Review challenged",
    "Inspect the disputed evidence",
    "Owner reopens and an independent review passes",
  ],
  access: [
    "stop",
    "Access or source unavailable",
    "Check access and linked work",
    "Source, context and reviewer are available",
  ],
  recovery: [
    "high",
    "Work needs recovery",
    "Inspect the attempt and remaining work",
    "An active replacement or completed task clears the hold",
  ],
  delivery: [
    "watch",
    "Waiting for pickup",
    "Check the worker acknowledgment",
    "Worker acknowledges or the attempt ends",
  ],
  evidence: [
    "high",
    "Evidence needs correction",
    "Request a focused review",
    "Current evidence passes",
  ],
  deadline: [
    "high",
    "Deadline at risk",
    "Review scope and timing",
    "Owner accepts or revises the deadline",
  ],
  outcome: [
    "high",
    "Outcome needs follow up",
    "Inspect the observation",
    "Record the corrected outcome or reopen the work",
  ],
} as const;
type Cause = keyof typeof policies;
type Criterion = State["requirements"][number];
function causeOf(r: Criterion): Cause | null {
  if (r.blocker === "receipt pending") return "receipt";
  if (r.blocker?.startsWith("Poggle ")) return "provider";
  if (r.verification === "disputed") return "dispute";
  if (
    [
      "missing task",
      "upgrade pending",
      "reviewer unavailable",
      "context incomplete",
    ].includes(r.blocker ?? "")
  )
    return "access";
  if (
    r.blocker === "recovery pending" ||
    ["abandoned", "failed"].includes(r.attempt)
  )
    return "recovery";
  if (r.attempt === "dispatched" && r.delivery !== "acknowledged")
    return "delivery";
  if (["failed", "stale"].includes(r.verification)) return "evidence";
  return null;
}
const hour = 3600000;
async function exceptions(ctx: QueryCtx, row: Row, state: State) {
  const groups = new Map<Cause, Criterion[]>();
  for (const r of state.requirements) {
    const cause = causeOf(r);
    if (cause) groups.set(cause, [...(groups.get(cause) ?? []), r]);
  }
  const now = Date.now();
  if (state.acceptance !== "accepted" && row.terms.deadline <= now + 6 * hour)
    groups.set("deadline", []);
  if (state.outcome === "missed" || state.outcome === "unknown")
    groups.set("outcome", []);
  const issues = await Promise.all(
    [...groups].map(async ([cause, criteria]) => {
      const [severity, title, next, resolves] = policies[cause];
      const key = digest([row.workspaceId, row._id, row.revision, cause]);
      const last = await ctx.db
        .query("operationLog")
        .withIndex("by_key", (q) => q.eq("key", key))
        .order("desc")
        .first();
      // Replayed failure events get new record IDs even when the evidence is identical.
      const basis = digest([
        key,
        criteria.map((r) => [
          r.id,
          r.subject,
          r.verification,
          r.reference,
          r.delivery,
          r.attempt,
          r.blocker,
        ]),
        cause === "outcome" ? state.observationId : null,
      ]);
      const active = last?.basis === basis ? last : null;
      const until = active?.until ?? 0;
      const status =
        active?.action === "acknowledge"
          ? "acknowledged"
          : until > now
            ? "snoozed"
            : "open";
      const due =
        cause === "outcome"
          ? (state.measureBy ?? state.deadline)
          : state.deadline;
      const nextCheck =
        status === "snoozed"
          ? until
          : severity === "stop" || due <= now
            ? now
            : Math.min(due, now + hour);
      return {
        key,
        cause,
        basis,
        token: digest([basis, last?._id]),
        severity,
        title,
        next,
        resolves,
        count: criteria.length || 1,
        criteria: criteria.map((r) => r.id),
        status,
        nextCheck,
        canSnooze: severity !== "stop" && due > now,
        at: active?.at ?? null,
        due,
      };
    }),
  );
  const rank = { stop: 0, high: 1, watch: 2 };
  return issues.sort(
    (a, b) =>
      rank[a.severity] - rank[b.severity] ||
      a.due - b.due ||
      a.key.localeCompare(b.key),
  );
}
const command = {
  id: v.id("commitments"),
  revision: v.number(),
  requestId: v.string(),
  token: v.string(),
};
async function previous(
  ctx: QueryCtx,
  id: Id<"commitments">,
  requestId: string,
  actor: string,
  hash: string,
) {
  if (!requestId.trim() || requestId.length > 180)
    throw new ConvexError("Request ID required");
  const prior = await ctx.db
    .query("operationLog")
    .withIndex("by_request", (q) =>
      q.eq("commitmentId", id).eq("requestId", requestId),
    )
    .unique();
  if (prior && (prior.actor !== actor || prior.digest !== hash))
    throw new ConvexError("Request conflict");
  return prior;
}
export const attention = mutation({
  args: {
    ...command,
    key: v.string(),
    action: v.union(
      v.literal("acknowledge"),
      v.literal("snooze"),
      v.literal("resume"),
    ),
  },
  handler: async (ctx, args) => {
    const { row, w, space, actor } = await read(ctx, args.id);
    await writable(ctx, w._id);
    if (actor !== row.terms.ownerId && actor !== w.ownerClerkId)
      throw new ConvexError("Owner required");
    const hash = digest(args);
    if (await previous(ctx, row._id, args.requestId, actor, hash))
      return { replayed: true };
    if (row.revision !== args.revision) throw new ConvexError("Stale revision");
    const issues = await exceptions(ctx, row, await project(ctx, row, space));
    const issue = issues.find(
      (i) => i.key === args.key && i.token === args.token,
    );
    if (!issue) throw new ConvexError("Stale exception");
    if (args.action === "snooze" && issue.severity === "stop")
      throw new ConvexError("Mandatory stop cannot be snoozed");
    const at = Date.now();
    const until =
      args.action === "snooze" ? Math.min(at + hour, issue.due) : undefined;
    if (until !== undefined && until <= at)
      throw new ConvexError("Deadline has passed");
    await ctx.db.insert("operationLog", {
      commitmentId: row._id,
      workspaceId: w._id,
      revision: row.revision,
      actor,
      key: issue.key,
      basis: issue.basis,
      action: args.action,
      title: issue.title,
      at,
      until,
      requestId: args.requestId,
      digest: hash,
    });
    return { replayed: false };
  },
});

async function summary(
  ctx: QueryCtx,
  row: Row,
  space: Doc<"spaces">,
  actor: string,
  canManage: boolean,
  enabled: boolean,
) {
  const state = await project(ctx, row, space);
  const first =
    state.requirements.find((r) => !r.blocker && r.verification !== "passed") ??
    state.requirements[0];
  const task = first && (await location(ctx, row, first.taskId));
  const issues = await exceptions(ctx, row, state);
  const owner = await ctx.db
    .query("users")
    .withIndex("by_clerk_id", (q) => q.eq("clerkId", row.terms.ownerId))
    .first();
  return {
    id: row._id,
    owner:
      row.terms.ownerId === actor ? "You" : owner?.name || "Commitment owner",
    canAct: enabled && (canManage || actor === row.terms.ownerId),
    objective: state.objective,
    revision: row.revision,
    deadline: state.deadline,
    importance: row.terms.importance,
    taskId: task?._id ?? null,
    listId: task?.listId ?? null,
    criteria: state.requirements.map((r) => ({
      id: r.id,
      criterion: r.criterion,
    })),
    decision: decisionFor(state),
    verification: state.verification,
    acceptance: state.acceptance,
    measureBy: state.measureBy,
    outcome: state.outcome,
    issues,
  };
}
export const desk = query({
  args: { ...tick, cursor: v.union(v.string(), v.null()) },
  handler: async (ctx, { spaceId, cursor }) => {
    const access = await visible(ctx, spaceId);
    if (!access) return null;
    const page = await ctx.db
      .query("commitments")
      .withIndex("by_space", (q) => q.eq("spaceId", spaceId))
      .order("desc")
      .paginate({ numItems: 4, cursor });
    const config = await settings(ctx, access.w._id);
    const enabled = config?.enabled === true && config.linkVersion === 1;
    const items = await Promise.all(
      page.page
        .filter((row) => row.workspaceId === access.w._id)
        .map((row) =>
          summary(
            ctx,
            row,
            access.space,
            access.actor,
            access.actor === access.w.ownerClerkId,
            enabled,
          ),
        ),
    );
    return { items, next: page.isDone ? null : page.continueCursor };
  },
});
// Aggregate slot pressure only. Restricted tasks never contribute labels or links.
export const capacity = query({
  args: tick,
  handler: async (ctx, { spaceId }) => {
    const access = await visible(ctx, spaceId);
    if (!access) return null;
    const all = await ctx.db
      .query("agents")
      .withIndex("by_parent", (q) =>
        q.eq("parentType", "workspace").eq("parentId", access.w._id),
      )
      .take(25);
    const now = Date.now(),
      cache = new Map<string, boolean>();
    let waves: Awaited<ReturnType<typeof agentTaskLoad>>["waveOwners"];
    let available = 0,
      reserved = 0,
      occupied = 0,
      total = 0;
    for (const a of all.slice(0, 24)) {
      if (
        a.status !== "active" ||
        a.stopRequestedAt !== undefined ||
        (a.role ?? "member") !== "member"
      )
        continue;
      const load = await agentTaskLoad(ctx, a, now, cache, waves);
      waves = load.waveOwners;
      const slots = a.maxConcurrentTasks ?? 1;
      available += Math.max(0, slots - load.occupied.size);
      reserved += load.pending.size;
      occupied += load.occupied.size;
      total += slots;
    }
    return { available, reserved, occupied, total, partial: all.length > 24 };
  },
});

const identity = { id: v.id("commitments"), criterionId: v.string() };
type Access = Awaited<ReturnType<typeof read>>;
async function inspection(ctx: QueryCtx, access: Access, criterionId: string) {
  const { row, w, actor, space } = access;
  const state = await project(ctx, row, space);
  const criterion = state.requirements.find((r) => r.id === criterionId);
  if (!criterion) throw new ConvexError("Stale criterion");
  const task = await location(ctx, row, criterion.taskId);
  if (!task) throw new ConvexError("Source no longer available");
  const [worker, handoff, config, events, log] = await Promise.all([
    latestExecutionAssignmentForTask(ctx, task._id),
    forTask(ctx, task._id),
    settings(ctx, w._id),
    // Outstanding receipts must survive a long history of settled effects.
    Promise.all(
      (["unknown", "awaiting", "settled", "absent"] as const).map((state) =>
        ctx.db
          .query("executionEffects")
          .withIndex("by_task_state", (q) =>
            q.eq("taskId", task._id).eq("state", state),
          )
          .order("desc")
          .take(9),
      ),
    ).then((groups) => groups.flat()),
    ctx.db
      .query("operationLog")
      .withIndex("by_commitment", (q) => q.eq("commitmentId", row._id))
      .order("desc")
      .take(13),
  ]);
  const active = !!(
    worker &&
    handoff &&
    handoff.workspaceId === w._id &&
    worker.workspaceId === w._id &&
    worker.handoffId === handoff._id &&
    worker.generation === handoff.generation &&
    worker._id === handoff.currentAssignmentId &&
    !handoff.cancelledAt &&
    !handoff.reviewRequired &&
    (!handoff.directive || handoff.directive.handledAt !== undefined) &&
    ACTIVE_EXECUTION_STATUSES.has(worker.status)
  );
  const enabled = !!(config?.enabled && config.linkVersion === 1);
  const manages = w.ownerClerkId === actor;
  const owner = actor === row.terms.ownerId;
  const reviewer = criterion.reviewerId === actor;
  const choices =
    active && manages
      ? await ctx.db
          .query("agents")
          .withIndex("by_parent", (q) =>
            q.eq("parentType", "workspace").eq("parentId", w._id),
          )
          .take(65)
      : [];
  const targets = choices
    .slice(0, 64)
    .filter(
      (a) =>
        a._id !== worker?.agentId &&
        a.status === "active" &&
        a.role !== "readonly" &&
        a.stopRequestedAt === undefined &&
        agentCanTouchList(a, task.listId) &&
        hasCapabilities(a.capabilities, task.requiredCapabilities),
    )
    .map((a) => ({ id: a._id, name: a.name }));
  const receipts = events
    .filter((e) => e.workspaceId === w._id)
    .slice(0, 8)
    .map((e) => ({
      state: e.state,
      sequence: e.sequence,
      generation: e.generation,
      action: e.action,
      at: e.createdAt,
      reference: e.reference ?? null,
      nextCheck: e.nextCheckAt ?? null,
    }));
  const history = log.slice(0, 12).map((e) => ({
    action: e.action,
    criterionId: e.criterionId ?? null,
    title: e.title,
    reason: e.reason ?? null,
    revision: e.revision,
    at: e.at,
    actor: e.actor,
    generation: e.generation ?? null,
    target: e.target ?? null,
  }));
  const remaining = [
    ...new Set(
      state.requirements.flatMap((r) =>
        r.blocker
          ? [r.blocker]
          : r.verification === "passed"
            ? []
            : ["review " + r.verification],
      ),
    ),
  ];
  if (state.acceptance !== "accepted") remaining.push("owner acceptance");
  if (state.outcome !== "met") remaining.push("outcome " + state.outcome);
  const token = digest([
    actor,
    w._id,
    row._id,
    row.revision,
    state.basis,
    state.acceptanceId,
    state.observationId,
    criterion,
    task.executionHoldId,
    task.executionRecovery,
    worker?._id,
    handoff?._id,
    handoff?.generation,
    handoff?.directive,
    events.map((e) => [e._id, e.sequence, e.state, e.reference]),
  ]);
  return {
    token,
    revision: row.revision,
    active,
    enabled,
    remaining,
    targets,
    targetsPartial: choices.length > 64,
    history,
    historyMore: log.length > 12,
    receipts,
    receiptsMore: events.length > 8,
    task: task.title,
    criterion: criterion.criterion,
    verification: criterion.verification,
    subject: criterion.subject,
    inputSubject: criterion.inputSubject,
    proof: criterion.proof,
    reference: criterion.reference,
    recovery: task.executionRecovery ?? null,
    delivery: criterion.delivery,
    attempt: criterion.attempt,
    generation: criterion.generation,
    handoffId: active ? handoff!._id : null,
    acceptanceId: state.acceptanceId,
    observationId: state.observationId,
    basis: state.basis,
    canChallenge:
      enabled &&
      (owner || manages || reviewer) &&
      criterion.currentReview &&
      criterion.verification !== "disputed" &&
      !criterion.blocker,
    canReopen:
      enabled &&
      (owner || manages) &&
      (criterion.currentReview ||
        criterion.challenged ||
        (!!criterion.proof &&
          ["failed", "withdrawn", "disputed"].includes(
            criterion.proof.status,
          ))),
    canRecover: enabled && manages && active,
    canReview:
      enabled &&
      reviewer &&
      !criterion.blocker &&
      !criterion.challenged &&
      !criterion.currentReview,
    canAccept: enabled && owner && state.ready && !state.acceptanceId,
    canObserve: enabled && owner && !!state.acceptanceId,
  };
}

export const inspect = query({
  args: { ...identity, minute: v.optional(v.number()) },
  handler: async (ctx, args) => {
    try {
      const access = await read(ctx, args.id);
      const record = await inspection(ctx, access, args.criterionId);
      const task = access.row.terms.requirements.find(
        (r) => r.id === args.criterionId,
      );
      const providers =
        task && record.proof
          ? await reviewLinks(ctx, task.taskId, args.id)
          : null;
      return { ...record, providers };
    } catch (e) {
      if (e instanceof ConvexError) return null;
      throw e;
    }
  },
});

export const decide = mutation({
  args: {
    ...command,
    ...identity,
    reason: v.string(),
    action: v.union(
      v.literal("challenge"),
      v.literal("reopen"),
      v.literal("cancel"),
      v.literal("reassign"),
    ),
    to: v.optional(v.id("agents")),
  },
  handler: async (ctx, args) => {
    const access = await read(ctx, args.id);
    const { row, actor, w } = access;
    await writable(ctx, w._id);
    if (!args.reason.trim() || args.reason.length > 500)
      throw new ConvexError("Reason required");
    if (args.action !== "reassign" && args.to)
      throw new ConvexError("Unexpected replacement");
    const hash = digest(args);
    if (await previous(ctx, row._id, args.requestId, actor, hash))
      return { replayed: true };
    if (args.revision !== row.revision) throw new ConvexError("Stale revision");
    if (
      (args.action === "cancel" || args.action === "reassign") &&
      actor !== w.ownerClerkId
    )
      throw new ConvexError("Workspace owner required");
    if (
      args.action === "reopen" &&
      actor !== w.ownerClerkId &&
      actor !== row.terms.ownerId
    )
      throw new ConvexError("Owner required");
    const d = await inspection(ctx, access, args.criterionId);
    if (d.token !== args.token) throw new ConvexError("Stale decision");
    const at = Date.now();
    const key = digest([
      args.action,
      row._id,
      args.criterionId,
      d.inputSubject,
    ]);
    if (args.action === "challenge") {
      if (!d.canChallenge)
        throw new ConvexError("Current reviewer or owner required");
    } else if (args.action === "reopen") {
      if (!d.canReopen)
        throw new ConvexError("Owner and current review required");
      const prior = await snapshot(ctx, row);
      if (!prior) throw new ConvexError("Missing revision");
      const revision = row.revision + 1;
      const epochs = prior.epochs.map((e) =>
        e.id === args.criterionId ? { id: e.id, since: revision } : e,
      );
      await ctx.db.insert("commitmentRevisions", {
        commitmentId: row._id,
        revision,
        terms: row.terms,
        epochs,
        affected: [args.criterionId],
        reason: args.reason,
        actor,
        at,
        requestId: "reopen." + hash,
        digest: hash,
      });
      await ctx.db.patch(row._id, { revision });
    } else {
      if (!d.canRecover || !d.handoffId || d.generation === null)
        throw new ConvexError("Workspace owner and active handoff required");
      if (
        args.action === "reassign" &&
        !d.targets.some((t) => t.id === args.to)
      )
        throw new ConvexError("Ineligible replacement");
      await recoverOne(ctx, {
        workspaceId: w._id,
        handoffId: d.handoffId,
        generation: d.generation,
        requestId: "operator." + hash,
        decision: args.action,
        to: args.to,
      });
    }
    await ctx.db.insert("operationLog", {
      commitmentId: row._id,
      workspaceId: w._id,
      revision: row.revision,
      criterionId: args.criterionId,
      actor,
      key,
      basis: d.token,
      title: d.criterion,
      reason: args.reason.trim(),
      generation: d.generation ?? undefined,
      target: args.to,
      action: args.action,
      at,
      requestId: args.requestId,
      digest: hash,
    });
    return { replayed: false };
  },
});
