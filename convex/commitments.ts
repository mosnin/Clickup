import { ConvexError, v, type Infer } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import {
  mutation,
  query,
  internalMutation,
  type MutationCtx,
  type QueryCtx,
} from "./_generated/server";
import {
  requireIdentity,
  requireSpaceAccess,
  requireTaskAccess,
  getSpaceForList,
} from "./_authz";
import { digest, eligible } from "./commitmentSupport";
import { project } from "./commitmentStatus";
import { paginationOptsValidator } from "convex/server";
import { source, terms } from "./commitmentSchema";

type Commitment = Doc<"commitments">;
type Terms = Infer<typeof terms>;
function check(value: unknown, message = "Invalid commitment"): asserts value {
  if (!value) throw new ConvexError(message);
}
function bounded(text: string, max = 500) {
  check(
    text.length <= max && text.trim().length > 0,
    "Invalid or missing text",
  );
}
async function workspace(ctx: QueryCtx, id: Id<"workspaces">) {
  const w = await ctx.db.get(id);
  check(w && w.suspendedAt === undefined, "Workspace unavailable");
  return w;
}
export async function scope(ctx: QueryCtx, spaceId: Id<"spaces">) {
  const { space, identity } = await requireSpaceAccess(ctx, spaceId);
  check(
    space.parentType === "workspace" && !space.archivedAt,
    "Workspace space required",
  );
  const w = await workspace(ctx, space.parentId as Id<"workspaces">);
  return { space, w, actor: identity.subject };
}
async function resolveSource(ctx: QueryCtx, input: Infer<typeof source>) {
  if (input.kind === "task")
    return scope(ctx, (await requireTaskAccess(ctx, input.id)).space._id);
  const plan = await ctx.db.get(input.id);
  check(plan, "Plan unavailable");
  const result = await scope(ctx, plan.spaceId);
  check(result.w._id === plan.workspaceId, "Plan unavailable");
  return result;
}
export async function read(ctx: QueryCtx, id: Id<"commitments">) {
  const row = await ctx.db.get(id);
  check(row, "Commitment unavailable");
  const current = await scope(ctx, row.spaceId);
  check(row.workspaceId === current.w._id, "Commitment unavailable");
  return { ...current, row };
}
export const settings = (ctx: QueryCtx, id: Id<"workspaces">) =>
  ctx.db
    .query("commitmentSettings")
    .withIndex("by_workspace", (q) => q.eq("workspaceId", id))
    .unique();
export async function writable(ctx: QueryCtx, id: Id<"workspaces">) {
  const state = await settings(ctx, id);
  check(
    state?.enabled && state.linkVersion === 1,
    "Commitment writes disabled",
  );
}

async function validate(
  ctx: QueryCtx,
  space: Doc<"spaces">,
  origin: Commitment["source"],
  input: Terms,
  creator: string,
  draft = false,
) {
  bounded(input.objective, 1000);
  bounded(input.ownerId, 200);
  bounded(input.timeZone, 90);
  check(
    Number.isSafeInteger(input.deadline) &&
      input.deadline > Date.now() &&
      Number.isSafeInteger(input.horizonMs) &&
      input.horizonMs > 0 &&
      input.deadline + input.horizonMs <= 8640000000000000,
    "Invalid time window",
  );
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: input.timeZone });
  } catch {
    throw new ConvexError("Invalid timezone");
  }
  check(
    Number.isSafeInteger(input.budget.minor) &&
      input.budget.minor >= 0 &&
      /^[A-Z]{3}$/.test(input.budget.currency),
    "Invalid budget",
  );
  check(input.constraints.length <= 20);
  for (const item of input.constraints) bounded(item);
  check(await eligible(ctx, space, input.ownerId), "Owner unavailable");
  check(
    input.requirements.length > 0 && input.requirements.length <= 24,
    "Use 1 to 24 requirements",
  );
  const plan = origin.kind === "plan" ? await ctx.db.get(origin.id) : null;
  const seen = new Set<string>();
  const tasks = new Map<Id<"tasks">, Doc<"tasks">>();
  for (const r of input.requirements) {
    check(
      /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,63}$/.test(r.id) && !seen.has(r.id),
      "Invalid or duplicate criterion ID",
    );
    seen.add(r.id);
    bounded(r.criterion);
    bounded(r.evidence);
    bounded(r.subjectRevision, 200);
    if (!draft || r.reviewerId) bounded(r.reviewerId, 200);
    const task = await ctx.db.get(r.taskId);
    check(
      task &&
        (origin.kind === "task"
          ? origin.id === task._id
          : plan?.tasks.some(
              (t) => t.taskId === task._id && t.listId === task.listId,
            )),
      "Required task outside source",
    );
    const list = await ctx.db.get(task.listId);
    check(
      list && (await getSpaceForList(ctx, list))?._id === space._id,
      "Required task outside space",
    );
    tasks.set(task._id, task);
    if (draft && !r.reviewerId) continue;
    check(
      r.reviewerId !== creator &&
        r.reviewerId !== input.ownerId &&
        !task.assigneeClerkIds.includes(r.reviewerId) &&
        task.claimedByActorId !== r.reviewerId &&
        (await eligible(ctx, space, r.reviewerId)),
      "Independent reviewer required",
    );
  }
  return tasks;
}

// Use one comparison for preview and persistence. A stable criterion ID
// survives sorting. A removed and reintroduced ID gets a fresh epoch.
function compareTerms(next: Terms, prior: Doc<"commitmentRevisions"> | null) {
  const revision = (prior?.revision ?? 0) + 1;
  const old = new Map(prior?.terms.requirements.map((r) => [r.id, r]));
  const epochs = next.requirements.map((r) => {
    const prev = prior?.epochs.find((e) => e.id === r.id);
    const same = prev && old.has(r.id) && digest(old.get(r.id)) === digest(r);
    old.delete(r.id);
    return { id: r.id, since: same ? prev.since : revision };
  });
  const affected = [
    ...old.keys(),
    ...epochs.filter((e) => e.since === revision).map((e) => e.id),
  ];
  return { revision, epochs, affected };
}
async function attached(
  ctx: QueryCtx,
  input: Commitment["source"],
  space: Doc<"spaces">,
) {
  const row = await ctx.db
    .query("commitments")
    .withIndex("by_source", (q) => q.eq("source.id", input.id))
    .unique();
  check(
    !row || (row.spaceId === space._id && row.workspaceId === space.parentId),
    "Source unavailable",
  );
  return row;
}
export const editor = query({
  args: { source },
  handler: async (ctx, { source }) => {
    try {
      const { w, space, actor } = await resolveSource(ctx, source);
      const row = await attached(ctx, source, space);
      const state = await settings(ctx, w._id);
      const plan = source.kind === "plan" ? await ctx.db.get(source.id) : null;
      const ids = [
        ...new Set([
          ...(row?.terms.requirements.map((r) => r.taskId) ?? []),
          ...(source.kind === "task"
            ? [source.id]
            : (plan?.tasks.map((t) => t.taskId) ?? [])),
        ]),
      ];
      const tasks = [];
      for (const id of ids.slice(0, 48)) {
        const task = await ctx.db.get(id);
        const list = task && (await ctx.db.get(task.listId));
        if (
          !task ||
          !list ||
          (await getSpaceForList(ctx, list))?._id !== space._id
        )
          continue;
        tasks.push({
          id,
          title: task.title,
          dueDate: task.dueDate ?? null,
          assignees: task.claimedByActorId
            ? [...new Set([...task.assigneeClerkIds, task.claimedByActorId])]
            : task.assigneeClerkIds,
        });
      }
      const members = await ctx.db
        .query("memberships")
        .withIndex("by_workspace", (q) => q.eq("workspaceId", w._id))
        .take(65);
      const candidates = new Set([
        actor,
        ...(row
          ? [
              row.terms.ownerId,
              ...row.terms.requirements.map((r) => r.reviewerId),
            ]
          : []),
        ...members.slice(0, 64).map((m) => m.userClerkId),
      ]);
      const people = [];
      for (const id of candidates) {
        if (!(await eligible(ctx, space, id))) continue;
        const user = await ctx.db
          .query("users")
          .withIndex("by_clerk_id", (q) => q.eq("clerkId", id))
          .first();
        people.push({
          id,
          name:
            user?.name ||
            (id === actor ? "You" : "Member " + (people.length + 1)),
        });
      }
      return {
        actor,
        title: plan?.name ?? tasks[0]?.title ?? "Work",
        objective: plan?.objective ?? tasks[0]?.title ?? "",
        creator: row?.createdBy ?? actor,
        revision: row?.revision ?? 0,
        id: row?._id ?? null,
        terms: row?.terms ?? null,
        people,
        tasks,
        partial: ids.length !== tasks.length || members.length > 64,
        enabled: state?.enabled === true && state.linkVersion === 1,
        canAssign: w.ownerClerkId === actor,
        canEdit:
          !row || row.terms.ownerId === actor || actor === w.ownerClerkId,
      };
    } catch (e) {
      if (e instanceof ConvexError) return null;
      throw e;
    }
  },
});

// Bound by the per commitment limit of 24 distinct criteria.
async function preserveLinks(ctx: QueryCtx, row: Commitment, terms: Terms) {
  if (!row.hasProviderWork) return;
  const reserved = await ctx.db.query("providerSpend")
    .withIndex("by_commitment", q => q.eq("commitmentId", row._id)).unique();
  check(!reserved || (terms.budget.currency === reserved.currency && terms.budget.minor >= reserved.minor),
    "Preserve the currency and reserved amount of linked work");
  const linked = await ctx.db.query("providerWork")
    .withIndex("by_commitment", q => q.eq("commitmentId", row._id)).take(25);
  check(linked.length <= 24, "Too many provider links");
  for (const work of linked) {
    check(terms.requirements.some(r => r.id === work.criterionId && r.taskId === work.taskId &&
      r.subjectRevision === work.subjectRevision), "Retain the linked provider input or create a new visit");
  }
}

async function inspect(
  ctx: QueryCtx,
  input: Commitment["source"],
  terms: Terms,
  revision: number,
) {
  const { w, space, actor } = await resolveSource(ctx, input);
  const row = await attached(ctx, input, space);
  check(
    (row?.revision ?? 0) === revision,
    "Stale commitment revision. Reopen the editor.",
  );
  const state = await settings(ctx, w._id);
  const prior = row ? await snapshot(ctx, row) : null;
  check(!row || prior, "Complete the link upgrade first");
  const { affected } = compareTerms(terms, prior);
  const tasks = await validate(
    ctx,
    space,
    input,
    terms,
    row?.createdBy ?? actor,
    true,
  );
  if (row) await preserveLinks(ctx, row, terms);
  const current = row ? await project(ctx, row, space) : null;
  const impact = terms.requirements.map((r) => {
    const existing = current?.requirements.find((x) => x.id === r.id);
    const change = !existing
      ? "new"
      : affected.includes(r.id)
        ? "recheck"
        : existing.verification === "passed"
          ? "retained"
          : "unverified";
    return {
      id: r.id,
      criterion: r.criterion,
      change,
      previous: existing?.verification ?? null,
    };
  });
  for (const old of current?.requirements ?? [])
    if (!terms.requirements.some((r) => r.id === old.id)) {
      impact.push({
        id: old.id,
        criterion: old.criterion,
        change: "removed",
        previous: old.verification,
      });
    }
  const missingReviewers = terms.requirements.filter(
    (r) => !r.reviewerId,
  ).length;
  const enabled = state?.enabled === true && state.linkVersion === 1;
  const permitted =
    w.ownerClerkId === actor ||
    (row ? row.terms.ownerId : terms.ownerId) === actor;
  const changed = !row || digest(terms) !== digest(row.terms);
  const canSave = enabled && permitted && changed && !missingReviewers;
  const active = [...tasks.values()];
  const lateTasks = active.filter(
    (t) =>
      t.dueDate !== undefined && t.dueDate > terms.deadline && !t.completedAt,
  ).length;
  const heldTasks = active.filter(
    (t) => t.executionHoldId || t.thrashHeldAt || t.executionRecovery,
  ).length;
  const result = {
    affected,
    impact,
    missingReviewers,
    canSave,
    permitted,
    enabled,
    changed,
    lateTasks,
    heldTasks,
    acceptance:
      changed && current?.acceptance === "accepted"
        ? "stale"
        : (current?.acceptance ?? "pending"),
    previousDeadline: row?.terms.deadline ?? null,
    previousBudget: row?.terms.budget ?? null,
  };
  return {
    ...result,
    previewId: digest([
      w._id,
      space._id,
      actor,
      input,
      terms,
      revision,
      active,
      current?.basis,
      current?.acceptanceId,
      current?.observationId,
      result,
    ]),
  };
}
export const preview = query({
  args: { source, terms, revision: v.number() },
  handler: (ctx, args) => inspect(ctx, args.source, args.terms, args.revision),
});
async function verifyPreview(
  ctx: QueryCtx,
  origin: Commitment["source"],
  terms: Terms,
  revision: number,
  previewId: string,
) {
  const result = await inspect(ctx, origin, terms, revision);
  check(
    result.canSave && result.previewId === previewId,
    "Preview changed. Review the current impact before saving.",
  );
}

export const setEnabled = mutation({
  args: { workspaceId: v.id("workspaces"), enabled: v.boolean() },
  handler: async (ctx, { workspaceId, enabled }) => {
    const { subject } = await requireIdentity(ctx);
    const w = await workspace(ctx, workspaceId);
    check(w.ownerClerkId === subject, "Workspace owner required");
    const prior = await settings(ctx, workspaceId);
    const empty = !(await ctx.db
      .query("commitments")
      .withIndex("by_workspace", (q) => q.eq("workspaceId", workspaceId))
      .first());
    const linkVersion = empty ? 1 : prior?.linkVersion;
    check(!enabled || linkVersion === 1, "Complete link upgrade first");
    const state = {
      enabled,
      linkVersion,
      changedBy: subject,
      changedAt: Date.now(),
    };
    if (prior) await ctx.db.patch(prior._id, state);
    else await ctx.db.insert("commitmentSettings", { workspaceId, ...state });
    return { enabled };
  },
});

export const create = mutation({
  args: {
    source,
    terms,
    requestId: v.string(),
    previewId: v.optional(v.string()),
  },
  handler: async (ctx, { previewId, ...args }) => {
    const { w, space, actor } = await resolveSource(ctx, args.source);
    await writable(ctx, w._id);
    check(
      actor === w.ownerClerkId || actor === args.terms.ownerId,
      "Owner required",
    );
    bounded(args.requestId, 180);
    const hash = digest(args);
    const prior = await ctx.db
      .query("commitments")
      .withIndex("by_request", (q) =>
        q.eq("workspaceId", w._id).eq("requestId", args.requestId),
      )
      .unique();
    if (prior) {
      check(
        prior.spaceId === space._id && prior.digest === hash,
        "Request conflict",
      );
      return { id: prior._id, revision: prior.revision, replayed: true };
    }
    check(
      !(await ctx.db
        .query("commitments")
        .withIndex("by_source", (q) => q.eq("source.id", args.source.id))
        .first()),
      "Commitment already attached",
    );
    if (previewId !== undefined)
      await verifyPreview(ctx, args.source, args.terms, 0, previewId);
    else await validate(ctx, space, args.source, args.terms, actor);
    const id = await ctx.db.insert("commitments", {
      workspaceId: w._id,
      spaceId: space._id,
      ...args,
      digest: hash,
      revision: 1,
      createdBy: actor,
      createdAt: Date.now(),
    });
    await seedLinks(ctx, (await ctx.db.get(id))!);
    return { id, revision: 1, replayed: false };
  },
});
export const get = query({
  args: { id: v.id("commitments") },
  handler: async (ctx, { id }) => (await read(ctx, id)).row,
});

async function syncLinks(ctx: MutationCtx, row: Commitment) {
  const expected = new Set(row.terms.requirements.map((r) => r.taskId));
  const links = await ctx.db
    .query("commitmentLinks")
    .withIndex("by_commitment", (q) => q.eq("commitmentId", row._id))
    .collect();
  for (const link of links) {
    if (link.workspaceId !== row.workspaceId || !expected.delete(link.taskId))
      await ctx.db.delete(link._id);
  }
  for (const taskId of expected)
    await ctx.db.insert("commitmentLinks", {
      taskId,
      commitmentId: row._id,
      workspaceId: row.workspaceId,
    });
}
export function snapshot(ctx: QueryCtx, row: Commitment) {
  return ctx.db
    .query("commitmentRevisions")
    .withIndex("by_revision", (q) =>
      q.eq("commitmentId", row._id).eq("revision", row.revision),
    )
    .unique();
}
async function seedLinks(ctx: MutationCtx, row: Commitment) {
  const prior = await snapshot(ctx, row);
  if (!prior) {
    check(row.revision === 1, "Missing amendment history");
    const epochs = row.terms.requirements.map((r) => ({ id: r.id, since: 1 }));
    await ctx.db.insert("commitmentRevisions", {
      commitmentId: row._id,
      revision: 1,
      terms: row.terms,
      epochs,
      affected: epochs.map((e) => e.id),
      reason: "Created",
      actor: row.createdBy,
      at: row.createdAt,
      requestId: row.requestId,
      digest: row.digest,
    });
  } else check(digest(prior.terms) === digest(row.terms), "Revision mismatch");
  await syncLinks(ctx, row);
}

// Pause writers while the workspace index is rebuilt. A committed page and its
// continuation advance together. No legacy work item gets an invented promise.
export const backfill = internalMutation({
  args: { workspaceId: v.id("workspaces"), limit: v.number() },
  handler: async (ctx, { workspaceId, limit }) => {
    const state = await settings(ctx, workspaceId);
    check(state && !state.enabled, "Disable commitment writes first");
    check(
      Number.isInteger(limit) && limit > 0 && limit <= 10,
      "Use a page size from 1 to 10",
    );
    if (state.linkVersion === 1) return { done: true, count: 0 };
    const page = await ctx.db
      .query("commitments")
      .withIndex("by_workspace", (q) => q.eq("workspaceId", workspaceId))
      .paginate({ cursor: state.cursor ?? null, numItems: limit });
    for (const row of page.page) await seedLinks(ctx, row);
    await ctx.db.patch(state._id, {
      cursor: page.isDone ? undefined : page.continueCursor,
      linkVersion: page.isDone ? 1 : undefined,
    });
    return { done: page.isDone, count: page.page.length };
  },
});
export const history = query({
  args: { id: v.id("commitments"), before: v.optional(v.number()) },
  handler: async (ctx, { id, before }) => {
    const { row } = await read(ctx, id);
    return ctx.db
      .query("commitmentRevisions")
      .withIndex("by_revision", (q) =>
        q.eq("commitmentId", id).lt("revision", before ?? row.revision + 1),
      )
      .order("desc")
      .take(20);
  },
});

export const amend = mutation({
  args: {
    id: v.id("commitments"),
    revision: v.number(),
    requestId: v.string(),
    reason: v.string(),
    terms,
    previewId: v.optional(v.string()),
  },
  handler: async (ctx, { previewId, ...args }) => {
    const { row, w, space, actor } = await read(ctx, args.id);
    await writable(ctx, w._id);
    check(
      actor === w.ownerClerkId || actor === row.terms.ownerId,
      "Owner required",
    );
    bounded(args.requestId, 180);
    bounded(args.reason);
    const prior = await ctx.db
      .query("commitmentRevisions")
      .withIndex("by_request", (q) =>
        q.eq("commitmentId", row._id).eq("requestId", args.requestId),
      )
      .unique();
    const hash = digest(args);
    if (prior) {
      check(prior.digest === hash && prior.actor === actor, "Request conflict");
      return {
        revision: prior.revision,
        affected: prior.affected,
        replayed: true,
      };
    }
    check(row.revision === args.revision, "Stale commitment revision");
    check(
      (await resolveSource(ctx, row.source)).space._id === row.spaceId,
      "Source moved",
    );
    if (previewId !== undefined)
      await verifyPreview(ctx, row.source, args.terms, row.revision, previewId);
    else await validate(ctx, space, row.source, args.terms, row.createdBy);
    const current = await snapshot(ctx, row);
    check(current, "Missing current revision");
    if (previewId === undefined) await preserveLinks(ctx, row, args.terms);
    const { revision, epochs, affected } = compareTerms(args.terms, current);
    await ctx.db.insert("commitmentRevisions", {
      commitmentId: row._id,
      terms: args.terms,
      revision,
      actor,
      epochs,
      affected,
      reason: args.reason,
      digest: hash,
      requestId: args.requestId,
      at: Date.now(),
    });
    await ctx.db.patch(row._id, { revision, terms: args.terms });
    await syncLinks(ctx, { ...row, terms: args.terms, revision });
    return { revision, affected, replayed: false };
  },
});

const eventArgs = {
  id: v.id("commitments"),
  revision: v.number(),
  requestId: v.string(),
};
export const status = query({
  args: { id: v.id("commitments") },
  handler: async (ctx, { id }) => {
    const { row, space } = await read(ctx, id);
    return project(ctx, row, space);
  },
});
export const forSource = query({
  args: { source },
  handler: async (ctx, args) => {
    const input = args.source;
    // Ordinary and personal workspaces do not require commitment adoption.
    await requireIdentity(ctx);
    const subject = await ctx.db.get(input.id);
    if (!subject) return null;
    const origin =
      input.kind === "task"
        ? (await requireTaskAccess(ctx, input.id)).space
        : (await requireSpaceAccess(ctx, (await ctx.db.get(input.id))!.spaceId))
            .space;
    if (origin.parentType !== "workspace" || origin.archivedAt) return null;
    const workspaceId = origin.parentId as Id<"workspaces">;
    const row = await ctx.db
      .query("commitments")
      .withIndex("by_source", (q) => q.eq("source.id", input.id))
      .first();
    const links =
      input.kind === "task"
        ? await ctx.db
            .query("commitmentLinks")
            .withIndex("by_task", (q) =>
              q.eq("workspaceId", workspaceId).eq("taskId", input.id),
            )
            .take(4)
        : [];
    const ids = new Set<Id<"commitments">>(row ? [row._id] : []);
    for (const link of links) ids.add(link.commitmentId);
    if (!ids.size) return null;
    await workspace(ctx, workspaceId);
    const records = [];
    for (const id of Array.from(ids).slice(0, 3)) {
      const record = await ctx.db.get(id);
      if (
        !record ||
        record.spaceId !== origin._id ||
        record.workspaceId !== workspaceId
      )
        continue;
      if (
        input.kind === "task" &&
        !record.terms.requirements.some((r) => r.taskId === input.id)
      )
        continue;
      records.push(await project(ctx, record, origin));
    }
    return { records, more: ids.size > 3 };
  },
});
export const events = query({
  args: {
    id: v.id("commitments"),
    paginationOpts: v.optional(paginationOptsValidator),
  },
  handler: async (ctx, { id, paginationOpts }) => {
    await read(ctx, id);
    return ctx.db
      .query("commitmentEvents")
      .withIndex("by_history", (q) => q.eq("commitmentId", id))
      .order("desc")
      .paginate(paginationOpts ?? { cursor: null, numItems: 20 });
  },
});
type Event = Doc<"commitmentEvents">;
async function prepare(
  ctx: MutationCtx,
  args: { id: Id<"commitments">; revision: number; requestId: string },
  kind: Event["kind"],
) {
  const { row, space, actor } = await read(ctx, args.id);
  await writable(ctx, row.workspaceId);
  bounded(args.requestId, 180);
  check(args.revision === row.revision, "Stale commitment revision");
  const receipt = await ctx.db
    .query("commitmentEvents")
    .withIndex("by_request", (q) =>
      q.eq("commitmentId", row._id).eq("requestId", args.requestId),
    )
    .unique();
  const hash = digest([kind, args]);
  check(
    !receipt || (receipt.digest === hash && receipt.actor === actor),
    "Request conflict",
  );
  const state = await project(ctx, row, space);
  const header = {
    commitmentId: row._id,
    revision: row.revision,
    kind,
    requestId: args.requestId,
    actor,
    digest: hash,
    at: Date.now(),
  };
  return { row, state, header, receipt };
}

export const review = mutation({
  args: {
    ...eventArgs,
    criterionId: v.string(),
    subject: v.string(),
    verdict: v.union(v.literal("passed"), v.literal("failed")),
    reference: v.string(),
  },
  handler: async (ctx, args) => {
    bounded(args.reference, 1000);
    const { state, header, receipt } = await prepare(ctx, args, "review");
    const item = state.requirements.find((x) => x.id === args.criterionId);
    check(
      item && item.reviewerId === header.actor && !item.blocker,
      "Current independent reviewer and completed work required",
    );
    check(item.subject === args.subject, "Stale subject");
    if (receipt) return { eventId: receipt._id, replayed: true };
    check(!item.challenged,"Owner must reopen the challenged review");
    const previous = item.reviewId ? await ctx.db.get(item.reviewId) : null;
    const disputed =
      previous?.subject === args.subject &&
      (previous.disputed === true || previous.verdict !== args.verdict);
    const eventId = await ctx.db.insert("commitmentEvents", {
      ...header,
      criterionId: item.id,
      subject: item.subject,
      verdict: args.verdict,
      reference: args.reference,
      disputed,
    });
    return { eventId, replayed: false };
  },
});
export const accept = mutation({
  args: { ...eventArgs, basis: v.string() },
  handler: async (ctx, args) => {
    const { row, state, header, receipt } = await prepare(
      ctx,
      args,
      "acceptance",
    );
    check(row.terms.ownerId === header.actor, "Owner required");
    check(
      state.ready && state.basis === args.basis,
      "Current evidence and resolved work required",
    );
    if (receipt) return { eventId: receipt._id, replayed: true };
    check(!state.acceptanceId, "Already accepted");
    const eventId = await ctx.db.insert("commitmentEvents", {
      ...header,
      basis: state.basis,
    });
    return { eventId, replayed: false };
  },
});
export const observe = mutation({
  args: {
    ...eventArgs,
    acceptanceId: v.id("commitmentEvents"),
    previousId: v.optional(v.id("commitmentEvents")),
    reference: v.string(),
    result: v.union(
      v.literal("met"),
      v.literal("missed"),
      v.literal("unknown"),
    ),
  },
  handler: async (ctx, args) => {
    bounded(args.reference, 1000);
    const { row, state, header, receipt } = await prepare(ctx, args, "outcome");
    check(
      row.terms.ownerId === header.actor &&
        state.acceptanceId === args.acceptanceId,
      "Current acceptance and owner required",
    );
    if (receipt) return { eventId: receipt._id, replayed: true };
    check(
      (args.previousId ?? null) === state.observationId,
      "Stale observation",
    );
    const eventId = await ctx.db.insert("commitmentEvents", {
      ...header,
      result: args.result,
      acceptanceId: args.acceptanceId,
      previousId: args.previousId,
      reference: args.reference,
    });
    return { eventId, replayed: false };
  },
});
