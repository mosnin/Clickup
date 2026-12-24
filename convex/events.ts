import { v } from "convex/values";
import { query } from "./_generated/server";
import type { MutationCtx, QueryCtx } from "./_generated/server";
import type { Doc, Id } from "./_generated/dataModel";
import { internal } from "./_generated/api";
import { canAccessSpace, getSpaceForList } from "./_authz";
import { eventVisibility, takeVisible } from "./_eventAccess";
import type { Actor } from "./_agentAuth";
import { ADMETOS_EVENT_TYPES, admetosBusConfig } from "./_admetosBus";
import { admetosAgentProofFor } from "./_admetosAgentProof";
import { workState } from "./_admetosObjects";
import { traceFor } from "./_admetosTrace";
import { FIRST_ATTEMPT_CLAIM, claimDelivery, newDelivery } from "./_admetosOutbox";

// Append-only activity log. emitEvent() is called from inside mutations
// (tasks, messages, sprints, scheduled tasks) so the event row commits in
// the same transaction as the change it describes. Webhook fan-out is
// scheduled from here too: matching subscriptions each get a delivery row
// plus a scheduled internal action that POSTs and retries.

export type EventInput = {
  scopeType: "user" | "workspace";
  scopeId: string;
  type: string;
  actor: Actor;
  entityType: string;
  entityId: string;
  entityTitle?: string;
  listId?: Id<"lists">;
  /**
   * The space the event happened in. Worked out from `listId` when left out;
   * pass it when the list is already gone (a deletion's own event).
   */
  spaceId?: Id<"spaces">;
  payload?: unknown;
};

export async function emitEvent(
  ctx: MutationCtx,
  e: EventInput,
): Promise<Id<"events">> {
  // Kept on the row so who may read it can still be answered after the list
  // (or the task, or the project) it was about has been deleted.
  let spaceId = e.spaceId;
  if (spaceId === undefined && e.listId !== undefined) {
    const list = await ctx.db.get(e.listId);
    const space = list ? await getSpaceForList(ctx, list) : null;
    spaceId = space?._id;
  }
  const eventId = await ctx.db.insert("events", {
    scopeType: e.scopeType,
    scopeId: e.scopeId,
    type: e.type,
    actorType: e.actor.type,
    actorId: e.actor.id,
    actorName: e.actor.name,
    entityType: e.entityType,
    entityId: e.entityId,
    entityTitle: e.entityTitle,
    listId: e.listId,
    ...(spaceId !== undefined ? { spaceId } : {}),
    payload: e.payload,
    createdAt: Date.now(),
  });

  const subs = await ctx.db
    .query("webhookSubscriptions")
    .withIndex("by_scope", (q) =>
      q.eq("scopeType", e.scopeType).eq("scopeId", e.scopeId),
    )
    .collect();
  for (const sub of subs) {
    if (!sub.enabled) continue;
    if (sub.eventTypes.length > 0 && !sub.eventTypes.includes(e.type)) {
      continue;
    }
    if (sub.listId !== undefined && sub.listId !== e.listId) continue;
    const deliveryId = await ctx.db.insert("webhookDeliveries", {
      subscriptionId: sub._id,
      eventId,
      eventType: e.type,
      status: "pending",
      attempts: 0,
      createdAt: Date.now(),
    });
    await ctx.scheduler.runAfter(0, internal.webhookDelivery.deliver, {
      deliveryId,
    });
  }

  // Live nudge alongside the webhook fan-out. Deliberately tiny: the id, the
  // type, who did it, and where. Anything that wants detail reads Convex,
  // which is already subscribed and authoritative — so a dropped message costs
  // a notification, never data.
  //
  // Scheduled rather than awaited: a slow or failing Ably must not extend or
  // roll back the transaction that just committed the change.
  await ctx.scheduler.runAfter(0, internal.realtime.publish, {
    channel: `operate:${e.scopeType}:${e.scopeId}`,
    name: e.type,
    data: {
      eventId,
      type: e.type,
      actorType: e.actor.type,
      actorId: e.actor.id,
      actorName: e.actor.name,
      entityType: e.entityType,
      entityId: e.entityId,
      entityTitle: e.entityTitle,
      listId: e.listId,
      at: Date.now(),
    },
  });

  await queueAdmetosPublish(ctx, eventId, e);

  return eventId;
}

// The Admetos event bus (convex/_admetosBus.ts). Inert unless the bus is
// configured, the event is one of the few Operate publishes, and the
// workspace mirrors an Admetos org.
//
// The event's outbox row is written here, in the mutation that made the
// change, so a crash after the commit cannot lose it (Admetos ADR 0060). The
// first attempt is scheduled, never awaited, for the same reason as the
// realtime nudge above, and holds the row under a lease from the start; if
// it never settles, the cron drain takes the row once the lease lapses.
//
// When the actor is an agent that called with its Admetos agent token, and
// the token has at least a minute left, the first attempt carries it so the
// event goes out as the agent (Admetos ADR 0019). The token then sits only in
// that one scheduled call's arguments, never on the row; retries never carry
// it. Any other agent, or a token too close to expiry, publishes as `system`
// with the agent in `data.actor`, as before.
//
// When a request from Admetos caused this mutation (a bus delivery, an MCP
// call), the row keeps that request's trace (_admetosTrace.ts), so every
// attempt goes out on it.
async function queueAdmetosPublish(
  ctx: MutationCtx,
  eventId: Id<"events">,
  e: EventInput,
): Promise<void> {
  const type = ADMETOS_EVENT_TYPES[e.type];
  if (e.scopeType !== "workspace" || !type) return;
  if (!admetosBusConfig()) return;
  const workspaceId = ctx.db.normalizeId("workspaces", e.scopeId);
  const workspace = workspaceId ? await ctx.db.get(workspaceId) : null;
  if (!workspace?.admetosOrgId) return;
  const now = Date.now();
  if (e.entityType === "task" && e.type.startsWith("task.")) {
    const id = ctx.db.normalizeId("tasks", e.entityId);
    const task = id ? await ctx.db.get(id) : null;
    if (!task || task.listId !== e.listId) return;
    const list = await ctx.db.get(task.listId);
    const space = list && await getSpaceForList(ctx, list);
    if (!space || space.private || space.parentType !== "workspace" || space.parentId !== workspace._id) return;
    const status = await ctx.db.get(task.statusId);
    if (!status && e.type !== "task.deleted") return;
    const head = await ctx.db.query("taskPublicationHeads")
      .withIndex("by_task", q => q.eq("taskId", task._id)).unique();
    // The graph orders by millisecond. Serialize per occurrence, even for
    // multiple transitions in the same mutation. Preserve the actual event clock.
    const version = Math.max(now, (head?.version ?? -1) + 1);
    const taskState = e.type === "task.deleted" ? "deleted" : workState(status?.category);
    await ctx.db.patch(eventId, { taskVersion: version, taskState });
    const next = { taskId: task._id, eventId, org: workspace.admetosOrgId, version };
    if (head) await ctx.db.replace(head._id, next);
    else await ctx.db.insert("taskPublicationHeads", next);
  }
  const proof = admetosAgentProofFor(ctx.db, e.actor, workspace._id, now);
  const traceId = traceFor(ctx.db);
  const held = claimDelivery(newDelivery(now), now, FIRST_ATTEMPT_CLAIM)!;
  const outboxId = await ctx.db.insert("admetosOutbox", {
    eventId,
    orgId: workspace.admetosOrgId,
    type,
    ...(traceId ? { traceId } : {}),
    status: held.status,
    attempts: held.attempts,
    nextAttemptAt: held.nextAttemptAt,
    claimId: held.claimId,
    createdAt: now,
    updatedAt: now,
  });
  await ctx.scheduler.runAfter(0, internal.admetosBus.publish, {
    outboxId,
    ...(proof
      ? {
          agent: {
            id: proof.admetosAgentId,
            token: proof.token,
            expiresAt: proof.expiresAt,
          },
        }
      : {}),
  });
}

// Resolve the scope (personal user or workspace) that a list lives in.
// Used by every task-related emitter.
export async function scopeForList(
  ctx: QueryCtx | MutationCtx,
  list: Doc<"lists">,
): Promise<{ scopeType: "user" | "workspace"; scopeId: string } | null> {
  const space = await getSpaceForList(ctx, list);
  if (!space) return null;
  return { scopeType: space.parentType, scopeId: space.parentId };
}

export async function userActor(
  ctx: QueryCtx | MutationCtx,
  clerkId: string,
): Promise<Actor> {
  const user = await ctx.db
    .query("users")
    .withIndex("by_clerk_id", (q) => q.eq("clerkId", clerkId))
    .unique();
  return {
    type: "user",
    id: clerkId,
    name: user?.name ?? user?.email ?? "Someone",
  };
}

// ── Human-facing feed ──────────────────────────────────────────────────

const MAX_FEED = 100;
// The most events one feed read looks at per scope to find visible ones.
const FEED_SCAN = 1000;

// Activity feed across everything the current user can see: their personal
// scope plus every workspace they belong to. Optionally narrowed to one
// scope. Newest first.
/**
 * One project's slice of the activity log.
 *
 * Events are recorded against a scope with an optional `listId`, so a
 * project's activity is the union of its lists' events plus anything recorded
 * against the project itself. Bounded by a scope-index read and then filtered
 * — there is no by-project index, and adding one would mean backfilling every
 * historical row for a panel that shows twelve lines.
 */
export const forProject = query({
  args: { projectId: v.id("projects"), limit: v.optional(v.number()) },
  handler: async (ctx, { projectId, limit }) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) return [];
    const project = await ctx.db.get(projectId);
    if (!project) return [];
    const space = await ctx.db.get(project.spaceId);
    if (!space) return [];
    if (!(await canAccessSpace(ctx, space, { subject: identity.subject }))) {
      return [];
    }

    const lists = await ctx.db
      .query("lists")
      .withIndex("by_parent", (q) =>
        q.eq("parentType", "project").eq("parentId", projectId),
      )
      .collect();
    const listIds = new Set<string>(lists.map((l) => l._id));

    const want = Math.min(limit ?? 12, 50);
    // Over-read then filter: most of a scope's events belong to other
    // projects, so a window of `want` would usually come back empty.
    const recent = await ctx.db
      .query("events")
      .withIndex("by_scope", (q) =>
        q.eq("scopeType", space.parentType).eq("scopeId", space.parentId),
      )
      .order("desc")
      .take(Math.max(want * 20, 200));

    return recent
      .filter(
        (e) =>
          (e.listId !== undefined && listIds.has(e.listId)) ||
          (e.entityType === "project" && e.entityId === projectId),
      )
      .slice(0, want)
      .map((e) => ({
        eventId: e._id,
        type: e.type,
        actorName: e.actorName,
        entityTitle: e.entityTitle,
        createdAt: e.createdAt,
      }));
  },
});

export const feed = query({
  args: {
    scopeType: v.optional(v.union(v.literal("user"), v.literal("workspace"))),
    scopeId: v.optional(v.string()),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) return [];
    const limit = Math.min(args.limit ?? 50, MAX_FEED);

    let scopes: { scopeType: "user" | "workspace"; scopeId: string }[];
    if (args.scopeType && args.scopeId) {
      // Authorize the requested scope.
      if (args.scopeType === "user") {
        if (args.scopeId !== identity.subject) return [];
      } else {
        const member = await ctx.db
          .query("memberships")
          .withIndex("by_user_and_workspace", (q) =>
            q
              .eq("userClerkId", identity.subject)
              .eq("workspaceId", args.scopeId as Id<"workspaces">),
          )
          .unique();
        if (!member) return [];
      }
      scopes = [{ scopeType: args.scopeType, scopeId: args.scopeId }];
    } else {
      const memberships = await ctx.db
        .query("memberships")
        .withIndex("by_user", (q) => q.eq("userClerkId", identity.subject))
        .collect();
      scopes = [
        { scopeType: "user" as const, scopeId: identity.subject },
        ...memberships.map((m) => ({
          scopeType: "workspace" as const,
          scopeId: m.workspaceId as string,
        })),
      ];
    }

    // Membership is not access to a workspace's private spaces, and an event
    // carries its subject's title and payload, so each scope is read until it
    // has `limit` events this person may see (bounded by FEED_SCAN).
    const visible = eventVisibility(ctx, identity.subject);
    const chunks: Doc<"events">[][] = [];
    for (const s of scopes) {
      chunks.push(
        await takeVisible(
          visible,
          ctx.db
            .query("events")
            .withIndex("by_scope", (q) =>
              q.eq("scopeType", s.scopeType).eq("scopeId", s.scopeId),
            )
            .order("desc"),
          limit,
          FEED_SCAN,
        ),
      );
    }
    return chunks
      .flat()
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, limit);
  },
});
