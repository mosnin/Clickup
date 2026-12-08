import { v } from "convex/values";
import { httpAction, internalMutation, internalQuery } from "./_generated/server";
import type { ActionCtx, MutationCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import {
  MAX_BODY_BYTES,
  accountsAction,
  actionItem,
  callApproval,
  callApprovalUpdate,
  WEBHOOK_SIGNATURE_HEADER,
  type AccountsAction,
  admetosConsumerConfig,
  agentAction,
  checkSignature,
  governStatusStopsAgent,
  openSecret,
  parseEnvelope,
  secretAad,
  FORMER_MEMBER,
} from "./_admetosInbound";
import {
  blockAdmetosAgent,
  revokeAdmetosAgentTokens,
} from "./_admetosAgentBlock";
import { emitEvent } from "./events";
import { continueTrace, logAdmetosRequest } from "./_admetosBus";
import { noteTrace } from "./_admetosTrace";
import { createTaskFromActionItem, settleHeldCall } from "./_admetosIntake";
import type { Actor } from "./_agentAuth";
import { unownedMarker } from "./_admetos";
import { roomKey } from "../src/lib/buzz/bridge";

// POST /admetos/events: the Admetos event bus delivering Govern's agent
// events and Podium's action items (rules in _admetosInbound.ts). Signature first, then one mutation
// that dedupes on the event id and applies it in the same transaction, so a
// redelivery is a no-op and the bus gets its 2xx without waiting on anything
// else.
//
// Govern suspending, pausing or revoking an agent pauses Operate's mirror of
// it at once (the same `status: "paused"` the agent page sets, which
// requireAgentByKey refuses on the next call). Reactivation does NOT resume
// it: Operate may have paused it for its own reasons, so a person here
// resumes it. Deletion pauses it, blocks the Govern id so a token cannot
// provision it again, and deletes its registered token rows.
//
// A Podium action item becomes a task in the Inbox list of the workspace
// mirroring the event's org (convex/_admetosIntake.ts), at most once per
// workspace however often it is delivered. So does a tool call Govern holds
// for approval, and when Govern decides it (or the gateway runs it) the same
// task records how it ended and stops asking anyone (settleHeldCall); an
// outcome that overtakes its request is kept and applied when the request
// arrives.
//
// Accounts' lifecycle events end or narrow access here the moment they end
// or narrow it in Admetos, because a membership Operate mirrored from an ID
// token would otherwise outlive the person's place in the org until they
// next signed in, which they never will:
//   - member.removed deletes the mirrored membership and the person's
//     registered gateway tokens, and gives up ownership Operate derived.
//   - member.role_changed sets the mirrored role (and ownership), only for a
//     membership Operate already holds: it never adds anyone.
//   - installation.removed (of Operate) and agent.revoked pause the agents
//     involved and delete their Admetos tokens, and the former deletes every
//     person token in the workspace, so nothing Admetos minted works here.
//   - organization.deleted does all of that and deletes every membership.
//   - person.erased (ADR 0020: the person deleted their Admetos account)
//     ends access as member.removed does, in case that has not arrived,
//     then erases Operate's copy of them: the profile row keeps only its id
//     and reads "Former member", their own settings, inbox, presence and
//     OAuth grants go, and the names copied onto this workspace's records
//     (and their personal space's) are replaced.
// The records themselves stay: deleting work is a decision for a person,
// and a platform admin can still export it.

const ADMETOS_ACTOR: Actor = { type: "system", id: "admetos", name: "Admetos" };

export const _secretsFor = internalQuery({
  args: { orgId: v.string() },
  handler: async (ctx, { orgId }) => {
    const rows = await ctx.db
      .query("admetosSubscriptions")
      .withIndex("by_org", (q) => q.eq("orgId", orgId))
      .collect();
    return rows.map((r) => ({
      subscriptionId: r.subscriptionId,
      sealedSecret: r.sealedSecret,
    }));
  },
});

export const apply = internalMutation({
  args: {
    orgId: v.string(),
    eventId: v.string(),
    type: v.string(),
    action: v.union(
      v.null(),
      v.object({
        kind: v.union(v.literal("status_changed"), v.literal("deleted")),
        admetosAgentId: v.string(),
        status: v.optional(v.string()),
      }),
    ),
    accounts: v.optional(
      v.union(
        v.object({
          kind: v.literal("member_removed"),
          userId: v.string(),
          reason: v.union(v.literal("removed"), v.literal("left")),
        }),
        v.object({
          kind: v.literal("member_role_changed"),
          userId: v.string(),
          role: v.union(v.literal("owner"), v.literal("admin"), v.literal("member")),
        }),
        v.object({ kind: v.literal("person_erased"), userId: v.string() }),
        v.object({ kind: v.literal("organization_deleted") }),
        v.object({ kind: v.literal("installation_removed") }),
        v.object({ kind: v.literal("agent_revoked"), admetosAgentId: v.string() }),
      ),
    ),
    actionItem: v.optional(
      v.object({
        sourceUrn: v.string(),
        title: v.string(),
        due: v.optional(v.number()),
        description: v.string(),
        approvalsRequired: v.optional(v.number()),
        links: v.array(
          v.object({
            rel: v.string(),
            urn: v.string(),
            is: v.optional(v.string()),
            title: v.optional(v.string()),
          }),
        ),
      }),
    ),
    heldCall: v.optional(
      v.object({
        sourceUrn: v.string(),
        status: v.union(
          v.literal("approved"),
          v.literal("denied"),
          v.literal("expired"),
          v.literal("executed"),
          v.literal("failed"),
          v.literal("refused"),
        ),
      }),
    ),
    // The delivery's trace (continueTrace): what this event causes Operate
    // to publish goes out on it (convex/_admetosTrace.ts).
    traceId: v.optional(v.string()),
  },
  handler: async (
    ctx,
    { orgId, eventId, type, action, accounts, actionItem: item, heldCall, traceId },
  ) => {
    noteTrace(ctx.db, traceId);
    const seen = await ctx.db
      .query("admetosInboundEvents")
      .withIndex("by_org_event", (q) =>
        q.eq("orgId", orgId).eq("eventId", eventId),
      )
      .first();
    if (seen) return { outcome: "duplicate" as const, paused: 0 };
    await ctx.db.insert("admetosInboundEvents", {
      orgId,
      eventId,
      type,
      receivedAt: Date.now(),
    });
    if (!action && !item && !accounts && !heldCall) {
      return { outcome: "ignored" as const, paused: 0 };
    }

    const workspace = await ctx.db
      .query("workspaces")
      .withIndex("by_admetos_org", (q) => q.eq("admetosOrgId", orgId))
      .first();
    if (!workspace) return { outcome: "ignored" as const, paused: 0 };

    if (item) {
      await createTaskFromActionItem(ctx, workspace._id, item);
      return { outcome: "applied" as const, paused: 0 };
    }
    if (heldCall) {
      await settleHeldCall(ctx, workspace._id, heldCall);
      return { outcome: "applied" as const, paused: 0 };
    }
    if (accounts) {
      const paused = await applyAccounts(ctx, workspace, orgId, accounts);
      return { outcome: "applied" as const, paused };
    }
    if (!action) return { outcome: "ignored" as const, paused: 0 };

    const stops =
      action.kind === "deleted" ||
      (action.status !== undefined && governStatusStopsAgent(action.status));
    if (!stops) return { outcome: "applied" as const, paused: 0 };

    // Only this org's workspace: an agent id is bound to one org, and an
    // agent in any other workspace is never touched by this org's event.
    const agents = (
      await ctx.db
        .query("agents")
        .withIndex("by_admetos_agent", (q) =>
          q.eq("admetosAgentId", action.admetosAgentId),
        )
        .collect()
    ).filter(
      (a) => a.parentType === "workspace" && a.parentId === workspace._id,
    );

    const paused = await stopAgents(
      ctx,
      workspace._id,
      agents,
      {
        admetosAgentId: action.admetosAgentId,
        ...(action.kind === "deleted"
          ? { governDeleted: true }
          : { governStatus: action.status }),
      },
      action.kind === "deleted",
    );
    if (action.kind === "deleted") {
      await blockAdmetosAgent(ctx, {
        workspaceId: workspace._id as Id<"workspaces">,
        admetosAgentId: action.admetosAgentId,
        reason: "govern_deleted",
        blockedBy: "admetos",
      });
    }
    return { outcome: "applied" as const, paused };
  },
});

/**
 * Pause each active agent (the agent page's pause, which requireAgentByKey
 * refuses) with an `agent.paused` event as the Admetos system actor, and,
 * when asked, delete its registered Admetos tokens. Returns how many paused.
 */
async function stopAgents(
  ctx: MutationCtx,
  workspaceId: Id<"workspaces">,
  agents: Doc<"agents">[],
  payload: Record<string, unknown>,
  revokeTokens: boolean,
): Promise<number> {
  let paused = 0;
  for (const agent of agents) {
    if (agent.status === "active") {
      await ctx.db.patch(agent._id, { status: "paused" });
      paused += 1;
      await emitEvent(ctx, {
        scopeType: "workspace",
        scopeId: workspaceId,
        type: "agent.paused",
        actor: ADMETOS_ACTOR,
        entityType: "agent",
        entityId: agent._id,
        entityTitle: agent.name,
        payload: { source: "admetos", ...payload },
      });
    }
    if (revokeTokens) await revokeAdmetosAgentTokens(ctx, agent._id);
  }
  return paused;
}

/** Delete a person's registered gateway tokens for one workspace. */
async function revokePersonTokens(
  ctx: MutationCtx,
  workspaceId: Id<"workspaces">,
  userClerkId?: string,
): Promise<void> {
  const rows = userClerkId
    ? await ctx.db
        .query("admetosPersonTokens")
        .withIndex("by_user", (q) => q.eq("userClerkId", userClerkId))
        .collect()
    : await ctx.db
        .query("admetosPersonTokens")
        .withIndex("by_workspace", (q) => q.eq("workspaceId", workspaceId))
        .collect();
  for (const row of rows) {
    if (row.workspaceId === workspaceId) await ctx.db.delete(row._id);
  }
}

async function applyAccounts(
  ctx: MutationCtx,
  workspace: Doc<"workspaces">,
  orgId: string,
  action: AccountsAction,
): Promise<number> {
  const workspaceId = workspace._id;
  const unowned = unownedMarker(orgId);

  if (
    action.kind === "member_removed" ||
    action.kind === "member_role_changed" ||
    action.kind === "person_erased"
  ) {
    const membership = await ctx.db
      .query("memberships")
      .withIndex("by_user_and_workspace", (q) =>
        q.eq("userClerkId", action.userId).eq("workspaceId", workspaceId),
      )
      .first();
    const person = await ctx.db
      .query("users")
      .withIndex("by_clerk_id", (q) => q.eq("clerkId", action.userId))
      .first();
    const audit = (type: string, payload: Record<string, unknown>) =>
      emitEvent(ctx, {
        scopeType: "workspace",
        scopeId: workspaceId,
        type,
        actor: ADMETOS_ACTOR,
        entityType: "member",
        entityId: action.userId,
        entityTitle: person?.name ?? action.userId,
        payload: { source: "admetos", ...payload },
      });
    if (action.kind === "member_removed" || action.kind === "person_erased") {
      if (membership) await ctx.db.delete(membership._id);
      await revokePersonTokens(ctx, workspaceId, action.userId);
      if (workspace.ownerClerkId === action.userId) {
        await ctx.db.patch(workspaceId, { ownerClerkId: unowned });
      }
      if (membership) {
        await audit("member.removed", {
          role: membership.role,
          reason: action.kind === "member_removed" ? action.reason : "left",
        });
      }
      if (action.kind === "person_erased") {
        await erasePerson(ctx, workspaceId, action.userId, person);
      }
      return 0;
    }
    // Never adds anyone: a role change for someone Operate has not seen is
    // applied when they first sign in, from their token.
    if (!membership) return 0;
    if (membership.role !== action.role) {
      await ctx.db.patch(membership._id, { role: action.role });
      await audit("member.role_changed", {
        role: action.role,
        previousRole: membership.role,
      });
    }
    if (action.role === "owner" && workspace.ownerClerkId === unowned) {
      await ctx.db.patch(workspaceId, { ownerClerkId: action.userId });
    } else if (action.role !== "owner" && workspace.ownerClerkId === action.userId) {
      await ctx.db.patch(workspaceId, { ownerClerkId: unowned });
    }
    return 0;
  }

  if (action.kind === "agent_revoked") {
    const agents = (
      await ctx.db
        .query("agents")
        .withIndex("by_admetos_agent", (q) =>
          q.eq("admetosAgentId", action.admetosAgentId),
        )
        .collect()
    ).filter((a) => a.parentType === "workspace" && a.parentId === workspaceId);
    return await stopAgents(
      ctx,
      workspaceId,
      agents,
      { admetosAgentId: action.admetosAgentId, accountsRevoked: true },
      true,
    );
  }

  // Operate uninstalled from the org, or the org deleted: nothing Admetos
  // minted may work here any more.
  const admetosAgents = (
    await ctx.db
      .query("agents")
      .withIndex("by_parent", (q) =>
        q.eq("parentType", "workspace").eq("parentId", workspaceId),
      )
      .collect()
  ).filter((a) => a.admetosAgentId);
  const paused = await stopAgents(
    ctx,
    workspaceId,
    admetosAgents,
    { [action.kind === "organization_deleted" ? "orgDeleted" : "installationRemoved"]: true },
    true,
  );
  await revokePersonTokens(ctx, workspaceId);
  if (action.kind === "organization_deleted") {
    const memberships = await ctx.db
      .query("memberships")
      .withIndex("by_workspace", (q) => q.eq("workspaceId", workspaceId))
      .collect();
    for (const m of memberships) await ctx.db.delete(m._id);
    await ctx.db.patch(workspaceId, { ownerClerkId: unowned });
  }
  return paused;
}

/**
 * Erase Operate's copy of a person whose Admetos account is gone (ADR 0020).
 * Idempotent: every step is a delete or an overwrite with the same value.
 *
 * The profile row is one per person, not per workspace, and the account it
 * mirrors no longer exists, so it keeps only its id (records still point at
 * it) and every reader shows "Former member". What only that person used
 * (appearance, layouts, favourites, notifications, their mention inbox,
 * presence, read markers, and every OAuth grant they approved, wherever its
 * agent lives) is deleted. Work in this workspace, and in their personal
 * space, stays; the names copied onto it are replaced. Another workspace's
 * copies wait for that workspace's own event.
 *
 * Most copies carry the person's id next to their name and are renamed by
 * id. A few carry only the name (a channel's last-message line, who retracted
 * a plan node, who wrote a page or chat mention); those are renamed by the
 * names this workspace's id-linked copies held, collected before they were
 * replaced, so the second workspace's event still finds them after the
 * profile row lost the name.
 */
async function erasePerson(
  ctx: MutationCtx,
  workspaceId: Id<"workspaces">,
  userId: string,
  person: Doc<"users"> | null,
): Promise<void> {
  const oldNames = new Set<string>();
  const remember = (name: string | undefined) => {
    if (name && name !== FORMER_MEMBER) oldNames.add(name);
  };
  if (person && !person.erasedAt) {
    remember(person.name);
    await ctx.db.patch(person._id, {
      name: FORMER_MEMBER,
      email: "",
      emailVerified: undefined,
      imageUrl: undefined,
      suspendedReason: undefined,
      erasedAt: Date.now(),
    });
  }

  const own = [
    ctx.db.query("uiPreferences").withIndex("by_user", (q) => q.eq("userClerkId", userId)).collect(),
    ctx.db.query("screenLayouts").withIndex("by_user", (q) => q.eq("userClerkId", userId)).collect(),
    ctx.db.query("favorites").withIndex("by_user", (q) => q.eq("userClerkId", userId)).collect(),
    ctx.db.query("notifications").withIndex("by_user", (q) => q.eq("userClerkId", userId)).collect(),
    ctx.db.query("mentions").withIndex("by_user", (q) => q.eq("mentionedClerkId", userId)).collect(),
    ctx.db.query("presence").withIndex("by_actor", (q) => q.eq("actorId", userId)).collect(),
    ctx.db.query("channelReads").withIndex("by_actor", (q) => q.eq("actorId", userId)).collect(),
    // A grant with no account behind it: a personal agent's token would
    // otherwise keep working, since it is checked against the id alone.
    ctx.db.query("oauthAuthorizationCodes").withIndex("by_user", (q) => q.eq("userClerkId", userId)).collect(),
    ctx.db.query("oauthAccessTokens").withIndex("by_user", (q) => q.eq("userClerkId", userId)).collect(),
  ];
  for (const rows of await Promise.all(own)) {
    for (const row of rows) await ctx.db.delete(row._id);
  }

  // Names copied onto this workspace's records, and onto their personal
  // space's, which no workspace event would otherwise reach.
  const scopes = [
    { scopeType: "workspace" as const, scopeId: String(workspaceId) },
    { scopeType: "user" as const, scopeId: userId },
  ];
  const inScope = (e: { scopeType: string; scopeId: string }) =>
    scopes.some((s) => s.scopeType === e.scopeType && s.scopeId === e.scopeId);

  const authored = await ctx.db
    .query("events")
    .withIndex("by_actor", (q) => q.eq("actorType", "user").eq("actorId", userId))
    .collect();
  for (const e of authored) {
    if (inScope(e) && e.actorName !== FORMER_MEMBER) {
      remember(e.actorName);
      await ctx.db.patch(e._id, { actorName: FORMER_MEMBER });
    }
  }
  const aboutThem = await ctx.db
    .query("events")
    .withIndex("by_actor", (q) => q.eq("actorType", "system").eq("actorId", "admetos"))
    .collect();
  for (const e of aboutThem) {
    if (inScope(e) && e.entityId === userId && e.entityTitle !== FORMER_MEMBER) {
      await ctx.db.patch(e._id, { entityTitle: FORMER_MEMBER });
    }
  }

  const pages: Doc<"pages">[] = [];
  const nodes: Doc<"planNodes">[] = [];
  for (const s of scopes) {
    pages.push(
      ...(await ctx.db
        .query("pages")
        .withIndex("by_scope", (q) => q.eq("scopeType", s.scopeType).eq("scopeId", s.scopeId))
        .collect()),
    );
    nodes.push(
      ...(await ctx.db
        .query("planNodes")
        .withIndex("by_scope_and_kind", (q) =>
          q.eq("scopeType", s.scopeType).eq("scopeId", s.scopeId),
        )
        .collect()),
    );
  }
  for (const page of pages) {
    const patch: Partial<Doc<"pages">> = {};
    if (page.createdByActorId === userId && page.createdByName !== FORMER_MEMBER) {
      remember(page.createdByName);
      patch.createdByName = FORMER_MEMBER;
    }
    if (page.updatedByActorId === userId && page.updatedByName !== FORMER_MEMBER) {
      remember(page.updatedByName);
      patch.updatedByName = FORMER_MEMBER;
    }
    if (Object.keys(patch).length) await ctx.db.patch(page._id, patch);
    const revisions = await ctx.db
      .query("pageRevisions")
      .withIndex("by_page", (q) => q.eq("pageId", page._id))
      .collect();
    for (const r of revisions) {
      if (r.actorId === userId && r.actorName !== FORMER_MEMBER) {
        remember(r.actorName);
        await ctx.db.patch(r._id, { actorName: FORMER_MEMBER });
      }
    }
  }
  for (const n of nodes) {
    const patch: Partial<Doc<"planNodes">> = {};
    if (n.authorId === userId && n.authorName !== FORMER_MEMBER) {
      remember(n.authorName);
      patch.authorName = FORMER_MEMBER;
    }
    if (n.acceptedByClerkId === userId && n.acceptedByName !== FORMER_MEMBER) {
      remember(n.acceptedByName);
      patch.acceptedByName = FORMER_MEMBER;
    }
    if (Object.keys(patch).length) await ctx.db.patch(n._id, patch);
  }

  // The copies that carry only a name.
  if (oldNames.size === 0) return;
  for (const n of nodes) {
    if (n.retractedByName && oldNames.has(n.retractedByName)) {
      await ctx.db.patch(n._id, { retractedByName: FORMER_MEMBER });
    }
  }
  const mentionParents: { parentType: "page" | "room"; parentId: string }[] =
    pages.map((p) => ({ parentType: "page" as const, parentId: p._id }));
  for (const s of scopes) {
    const channels = await ctx.db
      .query("channels")
      .withIndex("by_scope", (q) => q.eq("scopeType", s.scopeType).eq("scopeId", s.scopeId))
      .collect();
    for (const c of channels) {
      if (c.lastMessageByName && oldNames.has(c.lastMessageByName)) {
        await ctx.db.patch(c._id, { lastMessageByName: FORMER_MEMBER });
      }
    }
    const rooms = await ctx.db
      .query("buzzChannels")
      .withIndex("by_scope_channel", (q) =>
        q.eq("scopeType", s.scopeType).eq("scopeId", s.scopeId),
      )
      .collect();
    for (const room of rooms) {
      mentionParents.push({ parentType: "room", parentId: roomKey(s, room.channelId) });
    }
  }
  // Page and chat mentions of other people say who wrote them by name.
  for (const parent of mentionParents) {
    const mentions = await ctx.db
      .query("mentions")
      .withIndex("by_parent", (q) =>
        q.eq("parentType", parent.parentType).eq("parentId", parent.parentId),
      )
      .collect();
    for (const m of mentions) {
      if (m.byName && oldNames.has(m.byName)) {
        await ctx.db.patch(m._id, { byName: FORMER_MEMBER });
      }
    }
  }
}

function reply(status: number, error?: string): Response {
  return error
    ? Response.json({ error }, { status })
    : new Response(null, { status });
}

// Every delivery logs one line, in the same format as an outbound call
// (`admetos: POST /admetos/events trace=<id> -> <status>`), on the trace
// the bus sent or a new one when it sent none that is valid.
export const receive = httpAction(async (ctx, request) => {
  const trace = continueTrace(request.headers.get("traceparent"));
  let status: number | "failed" = "failed";
  try {
    const res = await receiveOn(ctx, request, trace.traceId);
    status = res.status;
    return res;
  } finally {
    logAdmetosRequest("POST", "/admetos/events", trace.traceId, status);
  }
});

async function receiveOn(
  ctx: ActionCtx,
  request: Request,
  traceId: string,
): Promise<Response> {
  const cfg = admetosConsumerConfig();
  if (!cfg) return reply(404, "not_configured");

  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > MAX_BODY_BYTES) return reply(413, "too_large");
  const raw = await request.text();
  if (new TextEncoder().encode(raw).length > MAX_BODY_BYTES) {
    return reply(413, "too_large");
  }

  // Unsigned until checked: the org only says whose secrets to try.
  const envelope = parseEnvelope(raw);
  if (!envelope) return reply(400, "malformed");

  const rows = await ctx.runQuery(internal.admetosInbound._secretsFor, {
    orgId: envelope.orgid,
  });
  const secrets: string[] = [];
  for (const row of rows) {
    const secret = await openSecret(
      cfg.secretKey,
      row.sealedSecret,
      secretAad(envelope.orgid, row.subscriptionId),
    );
    if (secret) secrets.push(secret);
  }
  const check = await checkSignature(
    secrets,
    raw,
    request.headers.get(WEBHOOK_SIGNATURE_HEADER),
  );
  // 401 for every refusal, so the reply says nothing about which orgs
  // Operate holds subscriptions for. The bus treats a 4xx as final.
  if (check !== "ok") return reply(401, `signature_${check}`);

  await ctx.runMutation(internal.admetosInbound.apply, {
    orgId: envelope.orgid,
    eventId: envelope.id,
    type: envelope.type,
    action: agentAction(envelope),
    accounts: accountsAction(envelope) ?? undefined,
    actionItem: actionItem(envelope) ?? callApproval(envelope) ?? undefined,
    heldCall: callApprovalUpdate(envelope) ?? undefined,
    traceId,
  });
  return reply(204);
}
