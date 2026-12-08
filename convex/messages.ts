import { ConvexError, v } from "convex/values";
import { mentionedActorIds } from "./_markdown";
import { mutation, query } from "./_generated/server";
import type { Doc, Id } from "./_generated/dataModel";
import type { MutationCtx, QueryCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import { requireIdentity, requireMessageParentAccess } from "./_authz";
import type { Actor } from "./_agentAuth";
import { emitEvent, scopeForList } from "./events";
import { indexableText, shouldIndexMessage } from "./_indexable";
import { notify } from "./notificationCenter";
import { enqueueAgentPingDelivery } from "./agentPingDeliveries";
import { bodyPreview, extractRefs } from "./_refs";
import { scopeChannel } from "./realtime";
import { checkProgram } from "../src/lib/genui";

async function describeMessageContext(
  ctx: MutationCtx,
  msg: Pick<Doc<"messages">, "parentType" | "parentId" | "body">,
): Promise<string> {
  if (msg.parentType === "task") {
    const task = await ctx.db.get(msg.parentId as Id<"tasks">);
    return task ? `task "${task.title}"` : "a task";
  }
  if (msg.parentType === "workspace") {
    const ws = await ctx.db.get(msg.parentId as Id<"workspaces">);
    return ws ? `the ${ws.name} workspace chat` : "a workspace chat";
  }
  if (msg.parentType === "channel") {
    const ch = await ctx.db.get(msg.parentId as Id<"channels">);
    return ch ? `#${ch.name}` : "a channel";
  }
  if (msg.parentType === "page") {
    const page = await ctx.db.get(msg.parentId as Id<"pages">);
    return page ? `the page "${page.title}"` : "a page";
  }
  return "a space";
}

function snippetFromBody(body: string): string {
  const stripped = body.replace(/@\[([^\]]+)\]\([^)]+\)/g, "@$1");
  const trimmed = stripped.trim();
  return trimmed.length > 240 ? trimmed.slice(0, 240) + "…" : trimmed;
}

const parentTypeValidator = v.union(
  v.literal("task"),
  v.literal("space"),
  v.literal("workspace"),
  v.literal("channel"),
  v.literal("page"),
);

// Scope (personal user / workspace) that a message parent lives in, for
// event emission.
export async function scopeForMessageParent(
  ctx: QueryCtx | MutationCtx,
  parentType: "task" | "space" | "workspace" | "channel" | "page",
  parentId: string,
): Promise<{ scopeType: "user" | "workspace"; scopeId: string } | null> {
  if (parentType === "workspace") {
    return { scopeType: "workspace", scopeId: parentId };
  }
  if (parentType === "page") {
    const page = await ctx.db.get(parentId as Id<"pages">);
    if (!page) return null;
    return { scopeType: page.scopeType, scopeId: page.scopeId };
  }
  if (parentType === "channel") {
    const channel = await ctx.db.get(parentId as Id<"channels">);
    if (!channel) return null;
    return { scopeType: channel.scopeType, scopeId: channel.scopeId };
  }
  if (parentType === "space") {
    const space = await ctx.db.get(parentId as Id<"spaces">);
    if (!space) return null;
    return { scopeType: space.parentType, scopeId: space.parentId };
  }
  const task = await ctx.db.get(parentId as Id<"tasks">);
  if (!task) return null;
  const list = await ctx.db.get(task.listId);
  if (!list) return null;
  return await scopeForList(ctx, list);
}

export const listForParent = query({
  args: { parentType: parentTypeValidator, parentId: v.string() },
  handler: async (ctx, { parentType, parentId }) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) return [];
    // Don't throw on read — just return empty if unauthorized so the UI
    // stays calm during route transitions.
    try {
      await requireMessageParentAccess(ctx, parentType, parentId);
    } catch {
      return [];
    }
    const all = await ctx.db
      .query("messages")
      .withIndex("by_parent", (q) =>
        q.eq("parentType", parentType).eq("parentId", parentId),
      )
      .collect();
    return all.sort((a, b) => a.createdAt - b.createdAt);
  },
});

// Mention candidates for the given parent: workspace members (or the
// personal user), plus every AI agent in the same scope. Agents come back
// user-shaped (their id in `clerkId`) so the composer, pills, and author
// rendering work unchanged; `isAgent` lets the UI badge them.
export const listMentionableUsers = query({
  args: { parentType: parentTypeValidator, parentId: v.string() },
  handler: async (ctx, { parentType, parentId }) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) return [];

    let workspaceId: Id<"workspaces"> | null = null;
    try {
      const ctx2 = await requireMessageParentAccess(ctx, parentType, parentId);
      workspaceId = ctx2.workspaceId;
    } catch {
      return [];
    }

    const people: {
      clerkId: string;
      name?: string;
      email: string;
      imageUrl?: string;
      isAgent?: boolean;
      admetosAgentId?: string;
    }[] = [];

    if (workspaceId === null) {
      // Personal — only the current user.
      const user = await ctx.db
        .query("users")
        .withIndex("by_clerk_id", (q) => q.eq("clerkId", identity.subject))
        .unique();
      if (user) people.push(user);
    } else {
      const memberships = await ctx.db
        .query("memberships")
        .withIndex("by_workspace", (q) => q.eq("workspaceId", workspaceId!))
        .collect();
      for (const m of memberships) {
        const user = await ctx.db
          .query("users")
          .withIndex("by_clerk_id", (q) => q.eq("clerkId", m.userClerkId))
          .unique();
        if (user) people.push(user);
      }
    }

    const scope =
      workspaceId === null
        ? { parentType: "user" as const, parentId: identity.subject }
        : { parentType: "workspace" as const, parentId: workspaceId };
    const agents = await ctx.db
      .query("agents")
      .withIndex("by_parent", (q) =>
        q.eq("parentType", scope.parentType).eq("parentId", scope.parentId),
      )
      .collect();
    for (const a of agents) {
      people.push({
        clerkId: a._id,
        name: a.name,
        email: "",
        isAgent: true,
        admetosAgentId: a.admetosAgentId,
      });
    }
    return people;
  },
});

// Is this id mentionable in the given scope? Members are; so are agents
// that live in the scope.
/**
 * Can this principal be mentioned in this scope?
 *
 * Shared with pages.ts: a mention that the mentioned party can't read is a
 * notification pointing at a 404, so both write paths check the same way.
 */
export async function canBeMentioned(
  ctx: MutationCtx,
  id: string,
  workspaceId: Id<"workspaces"> | null,
  personalSubject: string | null,
): Promise<boolean> {
  if (workspaceId !== null) {
    const member = await ctx.db
      .query("memberships")
      .withIndex("by_user_and_workspace", (q) =>
        q.eq("userClerkId", id).eq("workspaceId", workspaceId),
      )
      .unique();
    if (member) return true;
  } else if (personalSubject !== null && id === personalSubject) {
    return true;
  }
  // Agent ids are Convex document ids; a failed normalize is just "not an
  // agent".
  const agentId = ctx.db.normalizeId("agents", id);
  if (!agentId) return false;
  const agent = await ctx.db.get(agentId);
  if (!agent) return false;
  if (workspaceId !== null) {
    return (
      agent.parentType === "workspace" && agent.parentId === workspaceId
    );
  }
  return (
    agent.parentType === "user" && agent.parentId === (personalSubject ?? "")
  );
}

// ── Core write path (shared with the agent API) ────────────────────────

export type CreateMessageArgs = {
  parentType: "task" | "space" | "workspace" | "channel" | "page";
  parentId: string;
  body: string;
  parentMessageId?: Id<"messages">;
  assigneeClerkId?: string;
  mentionIds?: string[];
  /** An OpenUI Lang program for a card under the words. Agents only, channels only. */
  ui?: string;
};

export async function createMessageCore(
  ctx: MutationCtx,
  args: CreateMessageArgs,
  actor: Actor,
  workspaceId: Id<"workspaces"> | null,
): Promise<Id<"messages">> {
  if (!args.body.trim()) throw new ConvexError("Empty message");

  if (args.parentMessageId) {
    const root = await ctx.db.get(args.parentMessageId);
    if (
      !root ||
      root.parentType !== args.parentType ||
      root.parentId !== args.parentId
    ) {
      throw new ConvexError("Reply parent must belong to the same context");
    }
  }

  // References are parsed from the body, never passed in: the tokens are the
  // source of truth, so a client that forgets to send a refs array can't
  // produce a message whose stored references disagree with its own text.
  const refs = extractRefs(args.body);

  // A card is checked here, in the one core every writer goes through, and
  // stored as the program alone: nothing the caller sent besides it survives.
  // Agents only, because a person's card would be a person's words wearing an
  // interface; channels only, because that is where cards are drawn.
  let ui: Doc<"messages">["ui"];
  if (args.ui !== undefined) {
    if (actor.type !== "agent") throw new ConvexError("Only agents can post cards");
    if (args.parentType !== "channel") throw new ConvexError("Cards can only be posted in channels");
    const checked = checkProgram(args.ui);
    if (!checked.ok) throw new ConvexError(checked.reason);
    ui = checked.card;
  }

  const messageId = await ctx.db.insert("messages", {
    parentType: args.parentType,
    parentId: args.parentId,
    authorClerkId: actor.id,
    body: args.body,
    parentMessageId: args.parentMessageId,
    assigneeClerkId: args.assigneeClerkId,
    refs: refs.length > 0 ? refs : undefined,
    ui,
    createdAt: Date.now(),
  });

  const contextLabel = await describeMessageContext(ctx, {
    parentType: args.parentType,
    parentId: args.parentId,
    body: args.body,
  });
  const snippet = snippetFromBody(args.body);

  const scope = await scopeForMessageParent(
    ctx,
    args.parentType,
    args.parentId,
  );
  // Index deliberation, if there is any.
  //
  // Channels and task comments are where the arguing happens, and they were
  // the one place `semantic_search` could not reach — so "has anyone discussed
  // this?" was unanswerable by the tool built to answer it. The floor is
  // checked HERE rather than inside the action: a message that does not
  // qualify must not cost a scheduler hop, and most messages do not qualify.
  //
  // Only these two parent types. A space or workspace message is chat, and a
  // page comment sits beside a page that is already indexed in full.
  if (
    scope &&
    (args.parentType === "channel" || args.parentType === "task") &&
    shouldIndexMessage(args.body)
  ) {
    await ctx.scheduler.runAfter(0, internal.ai.indexMessage, {
      messageId,
      text: indexableText(args.body),
      scopeType: scope.scopeType,
      scopeId: scope.scopeId,
    });
  }

  // In personal scope, the only mentionable human is the space owner.
  const personalOwner =
    workspaceId === null && scope?.scopeType === "user"
      ? scope.scopeId
      : null;

  // For task comments, carry the listId so feeds and webhook consumers
  // can deep-link straight to /dashboard/l/<listId>/t/<taskId>.
  let taskListId: Id<"lists"> | undefined;
  if (args.parentType === "task") {
    const task = await ctx.db.get(args.parentId as Id<"tasks">);
    taskListId = task?.listId;
  }

  if (scope) {
    await emitEvent(ctx, {
      ...scope,
      type: "comment.created",
      actor,
      entityType: "message",
      entityId: messageId,
      entityTitle: contextLabel,
      listId: taskListId,
      payload: {
        parentType: args.parentType,
        parentId: args.parentId,
        snippet,
      },
    });
  }

  // Create mention rows. Validate that every mentioned principal can
  // actually see this context — silently drop the rest. Mentioned humans
  // get an email; mentioned agents get an event (their MCP inbox +
  // webhooks pick it up).
  // Derived from the body, unioned with whatever the caller passed.
  //
  // This used to trust `args.mentionIds` alone, four lines after a comment
  // arguing — about refs — that a caller-supplied array can disagree with the
  // text it claims to describe. It disagreed constantly: every agent had to
  // remember to duplicate each token it had just written (the MCP tool
  // description pleads for it), a human reply notified nobody, and a team on a
  // twelve-message thread learned to re-tag four names every time or move to
  // Slack. Parsing the body is the only source that cannot drift from what the
  // message actually says.
  //
  // Union rather than replace: a caller may legitimately notify somebody whose
  // token is not in this body — an assigned comment, a handoff. `canBeMentioned`
  // still gates every id below, so deriving more of them widens who is
  // considered, never who is allowed.
  const mentionIds = Array.from(
    new Set([...(args.mentionIds ?? []), ...mentionedActorIds(args.body)]),
  );
  for (const id of mentionIds) {
    if (id === actor.id) continue;
    const allowed = await canBeMentioned(ctx, id, workspaceId, personalOwner);
    if (!allowed) continue;

    await ctx.db.insert("mentions", {
      messageId,
      mentionedClerkId: id,
      parentType: args.parentType,
      parentId: args.parentId,
      createdAt: Date.now(),
    });

    if (scope) {
      await emitEvent(ctx, {
        ...scope,
        type: "mention.created",
        actor,
        entityType: "message",
        entityId: messageId,
        entityTitle: contextLabel,
        listId: taskListId,
        payload: {
          mentionedId: id,
          snippet,
          parentType: args.parentType,
          parentId: args.parentId,
        },
      });
    }

    // Direct push: mentioned agents with a notifyUrl get pinged even
    // without a webhook subscription.
    const mentionedAgentId = ctx.db.normalizeId("agents", id);
    if (mentionedAgentId) {
      const mentionedAgent = await ctx.db.get(mentionedAgentId);
      if (mentionedAgent && scope) {
        await enqueueAgentPingDelivery(ctx, {
          scopeType: scope.scopeType,
          scopeId: scope.scopeId,
          workspaceId:
            scope.scopeType === "workspace"
              ? (scope.scopeId as Id<"workspaces">)
              : undefined,
          sourceKind: "mention",
          sourceId: messageId,
          messageId,
          agentId: mentionedAgentId,
          taskId:
            args.parentType === "task"
              ? (args.parentId as Id<"tasks">)
              : undefined,
          push: mentionedAgent.notifyUrl !== undefined,
          type: "mention.created",
          payload: {
            parentType: args.parentType,
            parentId: args.parentId,
            snippet,
            byName: actor.name,
          },
        });
      }
    }

    const recipient = await ctx.db
      .query("users")
      .withIndex("by_clerk_id", (q) => q.eq("clerkId", id))
      .unique();
    if (recipient?.email) {
      await notify(ctx, {
        userClerkId: id,
        type: "mention",
        title: `${actor.name} mentioned you`,
        body: snippet,
        href: mentionHref(args.parentType, args.parentId, taskListId),
      });
      await ctx.scheduler.runAfter(
        0,
        internal.notifications.sendMentionEmail,
        {
          toEmail: recipient.email,
          toName: recipient.name,
          fromName: actor.name,
          snippet,
          contextLabel,
        },
      );
    }
  }

  // Channel bookkeeping: the rail sorts by activity and shows a preview, and
  // reading either from the messages table would mean a query per channel.
  if (args.parentType === "channel") {
    const channelId = ctx.db.normalizeId("channels", args.parentId);
    if (channelId) {
      await ctx.db.patch(channelId, {
        lastMessageAt: Date.now(),
        lastMessagePreview: bodyPreview(args.body),
        lastMessageByName: actor.name,
      });
      // The author has by definition read their own message.
      await markChannelReadCore(ctx, channelId, actor.id);
    }
  }

  // Ably carries the nudge. Convex subscriptions already deliver the message
  // itself to anyone with the query open — this is for the things a query
  // can't answer: a client that wants to know *now*, and every subscriber
  // that isn't a Convex client at all (agent runtimes, external listeners).
  if (scope) {
    await ctx.scheduler.runAfter(0, internal.realtime.publish, {
      channel: scopeChannel(scope.scopeType, scope.scopeId),
      name: "message.created",
      data: {
        messageId,
        parentType: args.parentType,
        parentId: args.parentId,
        byName: actor.name,
        byId: actor.id,
        snippet,
        refs,
      },
    });
  }

  return messageId;
}

/**
 * Move a participant's read cursor to now.
 *
 * Exported because both the human mutation and the write path use it — an
 * author who has to mark their own message read is an unread badge that
 * lights up for the person who just typed.
 */
export async function markChannelReadCore(
  ctx: MutationCtx,
  channelId: Id<"channels">,
  actorId: string,
): Promise<void> {
  const existing = await ctx.db
    .query("channelReads")
    .withIndex("by_channel_and_actor", (q) =>
      q.eq("channelId", channelId).eq("actorId", actorId),
    )
    .unique();
  const lastReadAt = Date.now();
  if (existing) {
    await ctx.db.patch(existing._id, { lastReadAt });
  } else {
    await ctx.db.insert("channelReads", { channelId, actorId, lastReadAt });
  }
}

// Best-effort deep link for a mention notification. Task mentions resolve
// through the message's cached listId; workspace/channel chat lands on the
// workspace; personal-scope messages fall back to the inbox.
function mentionHref(
  parentType: string,
  parentId: string,
  taskListId: Id<"lists"> | undefined,
): string {
  if (parentType === "task" && taskListId)
    return `/dashboard/l/${taskListId}/t/${parentId}`;
  if (parentType === "workspace")
    return `/dashboard/w/${parentId}?tab=chat`;
  if (parentType === "channel") return `/dashboard/chat?channel=${parentId}`;
  if (parentType === "page") return `/dashboard/pages/${parentId}`;
  return "/dashboard/inbox";
}

export const create = mutation({
  args: {
    parentType: parentTypeValidator,
    parentId: v.string(),
    body: v.string(),
    parentMessageId: v.optional(v.id("messages")),
    assigneeClerkId: v.optional(v.string()),
    mentionClerkIds: v.optional(v.array(v.string())),
  },
  handler: async (ctx, args) => {
    const { identity, workspaceId } = await requireMessageParentAccess(
      ctx,
      args.parentType,
      args.parentId,
    );
    const author = await ctx.db
      .query("users")
      .withIndex("by_clerk_id", (q) => q.eq("clerkId", identity.subject))
      .unique();
    const actor: Actor = {
      type: "user",
      id: identity.subject,
      name: author?.name ?? author?.email ?? "Someone",
    };
    return await createMessageCore(
      ctx,
      {
        parentType: args.parentType,
        parentId: args.parentId,
        body: args.body,
        parentMessageId: args.parentMessageId,
        assigneeClerkId: args.assigneeClerkId,
        mentionIds: args.mentionClerkIds,
      },
      actor,
      workspaceId,
    );
  },
});

export const update = mutation({
  args: {
    messageId: v.id("messages"),
    body: v.string(),
    mentionClerkIds: v.optional(v.array(v.string())),
  },
  handler: async (ctx, { messageId, body, mentionClerkIds }) => {
    const identity = await requireIdentity(ctx);
    const msg = await ctx.db.get(messageId);
    if (!msg) throw new ConvexError("Message not found");
    if (msg.authorClerkId !== identity.subject) {
      throw new ConvexError("Only the author can edit");
    }
    const { workspaceId } = await requireMessageParentAccess(
      ctx,
      msg.parentType,
      msg.parentId,
    );

    await ctx.db.patch(messageId, { body, editedAt: Date.now() });

    // Replace mentions: drop old rows, recreate from the new list.
    if (mentionClerkIds) {
      const old = await ctx.db
        .query("mentions")
        .withIndex("by_message", (q) => q.eq("messageId", messageId))
        .collect();
      for (const m of old) await ctx.db.delete(m._id);

      for (const id of new Set(mentionClerkIds)) {
        if (id === identity.subject) continue;
        const allowed = await canBeMentioned(
          ctx,
          id,
          workspaceId,
          workspaceId === null ? identity.subject : null,
        );
        if (!allowed) continue;
        await ctx.db.insert("mentions", {
          messageId,
          mentionedClerkId: id,
          parentType: msg.parentType,
          parentId: msg.parentId,
          createdAt: Date.now(),
        });
      }
    }
  },
});

/** Forget a message's embedding. No-op when it was never indexed. */
async function dropMessageEmbedding(
  ctx: MutationCtx,
  messageId: Id<"messages">,
): Promise<void> {
  const rows = await ctx.db
    .query("embeddings")
    .withIndex("by_parent", (q) =>
      q.eq("parentType", "message").eq("parentId", messageId),
    )
    .collect();
  for (const row of rows) await ctx.db.delete(row._id);
}

export const remove = mutation({
  args: { messageId: v.id("messages") },
  handler: async (ctx, { messageId }) => {
    const identity = await requireIdentity(ctx);
    const msg = await ctx.db.get(messageId);
    if (!msg) return;
    if (msg.authorClerkId !== identity.subject) {
      throw new ConvexError("Only the author can delete");
    }
    // Cascade replies and mentions.
    const replies = await ctx.db
      .query("messages")
      .withIndex("by_parent_message", (q) =>
        q.eq("parentMessageId", messageId),
      )
      .collect();
    for (const r of replies) {
      const ms = await ctx.db
        .query("mentions")
        .withIndex("by_message", (q) => q.eq("messageId", r._id))
        .collect();
      for (const m of ms) await ctx.db.delete(m._id);
      await dropMessageEmbedding(ctx, r._id);
      await ctx.db.delete(r._id);
    }
    const ms = await ctx.db
      .query("mentions")
      .withIndex("by_message", (q) => q.eq("messageId", messageId))
      .collect();
    for (const m of ms) await ctx.db.delete(m._id);
    // A deleted message must not stay findable. Deleting the row and leaving
    // its embedding behind is worse than never indexing it: search keeps
    // returning a preview of text that no longer exists anywhere, pointing at
    // an id that resolves to nothing.
    await dropMessageEmbedding(ctx, messageId);
    await ctx.db.delete(messageId);
  },
});

export const resolve = mutation({
  args: { messageId: v.id("messages"), resolved: v.boolean() },
  handler: async (ctx, { messageId, resolved }) => {
    const identity = await requireIdentity(ctx);
    const msg = await ctx.db.get(messageId);
    if (!msg) throw new ConvexError("Message not found");
    await requireMessageParentAccess(ctx, msg.parentType, msg.parentId);
    if (resolved) {
      await ctx.db.patch(messageId, {
        resolvedAt: Date.now(),
        resolvedByClerkId: identity.subject,
      });
    } else {
      await ctx.db.patch(messageId, {
        resolvedAt: undefined,
        resolvedByClerkId: undefined,
      });
    }
  },
});
