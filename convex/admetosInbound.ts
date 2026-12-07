import { v } from "convex/values";
import { httpAction, internalMutation, internalQuery } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import {
  MAX_BODY_BYTES,
  actionItem,
  WEBHOOK_SIGNATURE_HEADER,
  admetosConsumerConfig,
  agentAction,
  checkSignature,
  governStatusStopsAgent,
  openSecret,
  parseEnvelope,
  secretAad,
} from "./_admetosInbound";
import {
  blockAdmetosAgent,
  revokeAdmetosAgentTokens,
} from "./_admetosAgentBlock";
import { emitEvent } from "./events";
import { createTaskFromActionItem } from "./_admetosIntake";
import type { Actor } from "./_agentAuth";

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
// workspace however often it is delivered.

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
    actionItem: v.optional(
      v.object({
        sourceUrn: v.string(),
        title: v.string(),
        due: v.optional(v.number()),
        description: v.string(),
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
  },
  handler: async (ctx, { orgId, eventId, type, action, actionItem: item }) => {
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
    if (!action && !item) return { outcome: "ignored" as const, paused: 0 };

    const workspace = await ctx.db
      .query("workspaces")
      .withIndex("by_admetos_org", (q) => q.eq("admetosOrgId", orgId))
      .first();
    if (!workspace) return { outcome: "ignored" as const, paused: 0 };

    if (item) {
      await createTaskFromActionItem(ctx, workspace._id, item);
      return { outcome: "applied" as const, paused: 0 };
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

    let paused = 0;
    for (const agent of agents) {
      if (agent.status === "active") {
        await ctx.db.patch(agent._id, { status: "paused" });
        paused += 1;
        await emitEvent(ctx, {
          scopeType: "workspace",
          scopeId: workspace._id,
          type: "agent.paused",
          actor: ADMETOS_ACTOR,
          entityType: "agent",
          entityId: agent._id,
          entityTitle: agent.name,
          payload: {
            source: "admetos",
            admetosAgentId: action.admetosAgentId,
            ...(action.kind === "deleted"
              ? { governDeleted: true }
              : { governStatus: action.status }),
          },
        });
      }
      if (action.kind === "deleted") {
        await revokeAdmetosAgentTokens(ctx, agent._id);
      }
    }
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

function reply(status: number, error?: string): Response {
  return error
    ? Response.json({ error }, { status })
    : new Response(null, { status });
}

export const receive = httpAction(async (ctx, request) => {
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
    actionItem: actionItem(envelope) ?? undefined,
  });
  return reply(204);
});
