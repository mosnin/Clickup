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
  callApprovalEscalation,
  callApprovalUpdate,
  WEBHOOK_SIGNATURE_HEADER,
  type AccountsAction,
  admetosConsumerConfig,
  agentAction,
  checkSignature,
  holdAction,
  holdNoticeApplies,
  governStatusStopsAgent,
  openSecret,
  parseEnvelope,
  secretAad,
  RETIRED_SIGNING_KEYS_SETTING,
  retiredSigningKey,
  withRetiredKey,
} from "./_admetosInbound";
import {
  blockAdmetosAgent,
  revokeAdmetosAgentTokens,
} from "./_admetosAgentBlock";
import { emitEvent } from "./events";
import { continueTrace, logAdmetosRequest } from "./_admetosBus";
import { noteTrace } from "./_admetosTrace";
import { askApprovers, createTaskFromActionItem, escalateHeldCall, heldTaskId, settleHeldCall } from "./_admetosIntake";
import type { Actor } from "./_agentAuth";
import { admitMembershipChange, unownedMarker } from "./_admetos";
import { erasePerson } from "./_admetosErasure";
import { recountApprovals } from "./_admetosTeams";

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
//   - member.teams_changed (ADR 0042) is the same footing with the person's
//     teams: role and teams replace what is held, under the same version
//     rule; team.updated and team.deleted keep the teams' names.
//   - installation.removed (of Operate) and agent.revoked pause the agents
//     involved and delete their Admetos tokens, and the former deletes every
//     person token in the workspace, so nothing Admetos minted works here.
//   - organization.deleted does all of that and deletes every membership.
//   - person.erased (ADR 0020: the person deleted their Admetos account)
//     ends access as member.removed does, in case that has not arrived,
//     then erases Operate's copy of them: the profile row keeps only its id
//     and reads "Former member", their own settings, inbox, presence and
//     OAuth grants go, and the names copied onto this workspace's records
//     (and their personal space's) are replaced (convex/_admetosErasure.ts).
//   - signing_key.retired (ADR 0028, no org: the key is the issuer's) is
//     remembered for the deployment, and every Admetos token verified from
//     then on is refused if that key signed it.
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
          membershipVersion: v.optional(v.number()),
        }),
        v.object({
          kind: v.literal("member_role_changed"),
          userId: v.string(),
          role: v.union(v.literal("owner"), v.literal("admin"), v.literal("member")),
          membershipVersion: v.optional(v.number()),
          teams: v.optional(v.array(v.string())),
        }),
        v.object({ kind: v.literal("team_updated"), teamId: v.string(), name: v.string() }),
        v.object({ kind: v.literal("team_deleted"), teamId: v.string() }),
        v.object({
          kind: v.literal("person_erased"),
          userId: v.string(),
          membershipVersion: v.optional(v.number()),
        }),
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
        approverTeamId: v.optional(v.string()),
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
    // Govern handed a held call's team obligation to the org's admins (ADR 0044 decision 3d).
    escalated: v.optional(v.object({ sourceUrn: v.string(), team: v.string() })),
    // A hold the Admetos agent registry put on, or took off, one of Operate's agents (ADR 0055).
    hold: v.optional(
      v.object({
        kind: v.union(v.literal("held"), v.literal("released")),
        agentId: v.string(),
        seq: v.number(),
        hold: v.optional(v.union(v.literal("pause"), v.literal("stop"))),
      }),
    ),
    // signing_key.retired: the kid to refuse from now on, whichever org's
    // subscription delivered it.
    retiredKid: v.optional(v.string()),
    // The delivery's trace (continueTrace): what this event causes Operate
    // to publish goes out on it (convex/_admetosTrace.ts).
    traceId: v.optional(v.string()),
  },
  handler: async (
    ctx,
    {
      orgId,
      eventId,
      type,
      action,
      accounts,
      actionItem: item,
      heldCall,
      escalated,
      hold,
      retiredKid,
      traceId,
    },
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
    if (retiredKid) {
      await retireSigningKey(ctx, retiredKid);
      return { outcome: "applied" as const, paused: 0 };
    }
    if (!action && !item && !accounts && !heldCall && !escalated && !hold) {
      return { outcome: "ignored" as const, paused: 0 };
    }

    // A change to one person's membership applies only if it is not older
    // than the newest one applied (an event, or the token they signed in
    // with). The mark moves even before any workspace mirrors the org, so a
    // token minted before this change cannot create the membership later.
    // Erasure is applied whatever its version: it is final.
    if (
      accounts &&
      (accounts.kind === "member_removed" ||
        accounts.kind === "member_role_changed" ||
        accounts.kind === "person_erased")
    ) {
      const current = await admitMembershipChange(
        ctx,
        orgId,
        accounts.userId,
        accounts.membershipVersion,
      );
      if (!current && accounts.kind !== "person_erased") {
        return { outcome: "ignored" as const, paused: 0 };
      }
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
    if (escalated) {
      const result = await escalateHeldCall(ctx, workspace._id, escalated);
      if (result === "moved") {
        const task = await heldTaskId(ctx, workspace._id, escalated.sourceUrn);
        if (task) await askApprovers(ctx, workspace._id, task);
      }
      return { outcome: result === "ignored" ? ("ignored" as const) : ("applied" as const), paused: 0 };
    }
    if (hold) {
      const paused = await applyHold(ctx, workspace._id, hold);
      return { outcome: "applied" as const, paused };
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
 * Remember a retired signing key for the deployment. The Next side refuses a
 * token signed with it from the next verification on (src/lib/admetos/oidc.ts
 * asks users.isAdmetosSigningKeyRetired), on every instance, rather than when
 * its cached key set runs out.
 */
async function retireSigningKey(ctx: MutationCtx, kid: string) {
  const row = await ctx.db
    .query("platformSettings")
    .withIndex("by_key", (q) => q.eq("key", RETIRED_SIGNING_KEYS_SETTING))
    .first();
  const value = withRetiredKey(row?.value, kid);
  if (row) {
    await ctx.db.patch(row._id, { value, updatedByClerkId: "admetos", updatedAt: Date.now() });
  } else {
    await ctx.db.insert("platformSettings", {
      key: RETIRED_SIGNING_KEYS_SETTING,
      value,
      updatedByClerkId: "admetos",
      updatedAt: Date.now(),
    });
  }
}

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

/**
 * A registry hold (ADR 0055) on one of this workspace's agents. A pause is
 * the agent page's pause; a stop is the agent page's stop as well, so its
 * writes are refused and its runtime is told. A release lifts only what a
 * hold did: an agent a person paused here stays paused. Only a notice newer
 * than the last one applied changes anything.
 */
async function applyHold(
  ctx: MutationCtx,
  workspaceId: Id<"workspaces">,
  hold: { kind: "held" | "released"; agentId: string; seq: number; hold?: "pause" | "stop" },
): Promise<number> {
  const id = ctx.db.normalizeId("agents", hold.agentId);
  const agent = id ? await ctx.db.get(id) : null;
  if (!agent || agent.parentType !== "workspace" || agent.parentId !== workspaceId) return 0;
  if (!holdNoticeApplies(agent.admetosHoldSeq, hold.seq)) return 0;
  const event = (type: "agent.paused" | "agent.resumed" | "agent.stopped") =>
    emitEvent(ctx, {
      scopeType: "workspace",
      scopeId: workspaceId,
      type,
      actor: ADMETOS_ACTOR,
      entityType: "agent",
      entityId: agent._id,
      entityTitle: agent.name,
      payload: { source: "admetos", hold: hold.hold ?? "release", seq: hold.seq },
    });
  if (hold.kind === "released") {
    const lifts = agent.admetosHold !== undefined;
    await ctx.db.patch(agent._id, {
      admetosHoldSeq: hold.seq,
      admetosHold: undefined,
      ...(lifts && agent.admetosHold === "pause" ? { status: "active" as const } : {}),
    });
    if (lifts && agent.admetosHold === "pause" && agent.status === "paused") await event("agent.resumed");
    return 0;
  }
  if (hold.hold === "stop") {
    await ctx.db.patch(agent._id, {
      admetosHoldSeq: hold.seq,
      admetosHold: "stop",
      status: "paused",
      stopRequestedAt: Date.now(),
      stopReason: "Stopped in Admetos",
      stopRequestedBy: "admetos",
    });
    await revokeAdmetosAgentTokens(ctx, agent._id);
    await event("agent.stopped");
    return agent.status === "active" ? 1 : 0;
  }
  // A pause on an agent a person already paused records the hold and changes nothing else:
  // its release must not start an agent somebody here stopped.
  await ctx.db.patch(agent._id, {
    admetosHoldSeq: hold.seq,
    ...(agent.status === "active" ? { admetosHold: "pause" as const, status: "paused" as const } : {}),
  });
  if (agent.status === "active") {
    await event("agent.paused");
    return 1;
  }
  return 0;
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

function sameTeams(a: string[] | undefined, b: string[]): boolean {
  return a !== undefined && a.length === b.length && a.every((t, i) => t === b[i]);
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
      // Their approvals on tasks still waiting stop counting (ADR 0044).
      await recountApprovals(ctx, workspaceId, action.userId);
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
    // The footing is whole (ADR 0042): the teams it names replace those held.
    if (action.teams && !sameTeams(membership.admetosTeams, action.teams)) {
      await ctx.db.patch(membership._id, { admetosTeams: action.teams });
      await audit("member.teams_changed", { teams: action.teams.length });
      // An approval given while in a team they have left stops counting (ADR 0044).
      await recountApprovals(ctx, workspaceId, action.userId);
    }
    if (action.role === "owner" && workspace.ownerClerkId === unowned) {
      await ctx.db.patch(workspaceId, { ownerClerkId: action.userId });
    } else if (action.role !== "owner" && workspace.ownerClerkId === action.userId) {
      await ctx.db.patch(workspaceId, { ownerClerkId: unowned });
    }
    return 0;
  }

  if (action.kind === "team_updated" || action.kind === "team_deleted") {
    const row = await ctx.db
      .query("admetosTeams")
      .withIndex("by_workspace_team", (q) =>
        q.eq("workspaceId", workspaceId).eq("teamId", action.teamId),
      )
      .first();
    const now = Date.now();
    if (action.kind === "team_deleted") {
      if (!row) {
        await ctx.db.insert("admetosTeams", { workspaceId, teamId: action.teamId, name: "", deletedAt: now, updatedAt: now });
      } else if (row.deletedAt === undefined) {
        await ctx.db.patch(row._id, { deletedAt: now, updatedAt: now });
      }
      return 0;
    }
    // A rename that arrives after the deletion does not bring the team back.
    if (row?.deletedAt !== undefined) return 0;
    if (!row) {
      await ctx.db.insert("admetosTeams", { workspaceId, teamId: action.teamId, name: action.name, updatedAt: now });
    } else if (row.name !== action.name) {
      await ctx.db.patch(row._id, { name: action.name, updatedAt: now });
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

  // Fence all space mappings at once. Reinstalling requires fresh provisioning.
  const priorWorkspace = await ctx.db.get(workspaceId);
  if (priorWorkspace) await ctx.db.patch(workspaceId, { providerEpoch: (priorWorkspace.providerEpoch ?? 0) + 1 });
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
    escalated: callApprovalEscalation(envelope) ?? undefined,
    hold: holdAction(envelope) ?? undefined,
    retiredKid: retiredSigningKey(envelope) ?? undefined,
    traceId,
  });
  return reply(204);
}
