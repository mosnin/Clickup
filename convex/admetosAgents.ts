import { ConvexError, v } from "convex/values";
import { mutation } from "./_generated/server";
import type { Id } from "./_generated/dataModel";
import {
  ADMETOS_AGENT_SCOPES,
  agentTokenSecret,
  secretsMatch,
} from "./_admetos";
import { assertCanCreateAgent } from "./_adminEntitlements";
import { emitEvent } from "./events";
import { isAdmetosAgentBlocked } from "./_admetosAgentBlock";

// Admetos agent tokens (Admetos ADR 0011) on Operate's MCP endpoint.
//
// An agent Govern vouches for presents a short-lived ES256 `at+jwt` instead of
// an Operate `cua_` key. Convex cannot verify it (no JWKS fetch, no WebCrypto
// in the default runtime), so the split is:
//
//   1. src/lib/admetos/agent-token.ts (Next) verifies signature, iss, aud,
//      typ, lifetime and the agent shape, and refuses a person's token.
//   2. It calls registerAgentToken here with ADMETOS_AGENT_TOKEN_SECRET and
//      the verified claims. Only a caller holding that secret can make a
//      claim count, so no browser can hand Convex an org or agent id.
//   3. The token's SHA-256 is stored; the token itself then works as the
//      agent's `apiKey` in every agentApi function until it expires, through
//      requireAgentByKey like any other credential. One code path.
//
// The org maps to the workspace mirroring it (`workspaces.admetosOrgId`). The
// agent is keyed by its Govern id and provisioned on first use, read-only:
// a workspace admin promotes it from the agent page like any other agent.

const TOKEN_HASH = /^[0-9a-f]{64}$/;
const AGENT_ID = /^agt_[A-Za-z0-9_]{8,64}$/;
// Agent tokens live five minutes; a registration claiming longer is not one.
const MAX_TOKEN_LIFETIME_MS = 5 * 60 * 1000 + 30_000;
// Expired registrations swept per call. Each call adds one row, so sweeping
// more than one keeps the table bounded without a cron.
const SWEEP = 8;

function refuse(code: string, message: string): never {
  throw new ConvexError({ code, message });
}

export const registerAgentToken = mutation({
  args: {
    secret: v.string(),
    tokenHash: v.string(),
    expiresAt: v.number(),
    orgId: v.string(),
    agentId: v.string(),
    agentName: v.string(),
    scopes: v.array(v.string()),
  },
  handler: async (ctx, args) => {
    const expected = agentTokenSecret();
    if (!expected || !secretsMatch(args.secret, expected)) {
      refuse("forbidden", "Not authorized");
    }
    const now = Date.now();
    const name = args.agentName.trim();
    if (
      !TOKEN_HASH.test(args.tokenHash) ||
      !AGENT_ID.test(args.agentId) ||
      !args.orgId ||
      !name ||
      name.length > 200 ||
      args.expiresAt <= now ||
      args.expiresAt > now + MAX_TOKEN_LIFETIME_MS
    ) {
      refuse("invalid_request", "Malformed agent token registration");
    }
    const scopes = args.scopes.filter((s) =>
      (ADMETOS_AGENT_SCOPES as readonly string[]).includes(s),
    );
    if (scopes.length === 0) {
      refuse("insufficient_scope", "The agent token grants no Operate scope");
    }

    const workspace = await ctx.db
      .query("workspaces")
      .withIndex("by_admetos_org", (q) => q.eq("admetosOrgId", args.orgId))
      .first();
    if (!workspace) {
      refuse(
        "org_not_linked",
        "This organization has no Operate workspace. Someone in it signs in to Operate with Admetos first.",
      );
    }
    if (workspace.suspendedAt !== undefined) {
      refuse("workspace_suspended", "This workspace is suspended");
    }

    // Removed here (or deleted in Govern): stays removed until an owner or
    // admin lifts the block, rather than coming back on its next token.
    if (await isAdmetosAgentBlocked(ctx, workspace._id, args.agentId)) {
      refuse(
        "agent_removed",
        "This agent was removed from the workspace. An owner or admin can allow it again.",
      );
    }

    let agent = await ctx.db
      .query("agents")
      .withIndex("by_admetos_agent", (q) =>
        q.eq("admetosAgentId", args.agentId),
      )
      .first();
    if (
      agent &&
      (agent.parentType !== "workspace" || agent.parentId !== workspace._id)
    ) {
      // Accounts binds an agent id to one org forever; a mismatch here means
      // the workspace mapping changed under it. Refuse rather than move it.
      refuse("agent_mismatch", "This agent belongs to another workspace");
    }
    if (!agent) {
      await assertCanCreateAgent(ctx, "workspace", workspace._id);
      const agentDocId: Id<"agents"> = await ctx.db.insert("agents", {
        name,
        parentType: "workspace",
        parentId: workspace._id,
        status: "active",
        // Least privilege: an agent nobody here has looked at yet can read
        // and not write. An admin promotes it on the agent page.
        role: "readonly",
        admetosAgentId: args.agentId,
        createdByClerkId: `admetos-agent:${args.agentId}`,
        createdAt: now,
      });
      agent = (await ctx.db.get(agentDocId))!;
      await emitEvent(ctx, {
        scopeType: "workspace",
        scopeId: workspace._id,
        type: "agent.created",
        actor: { type: "system", id: "admetos", name: "Admetos" },
        entityType: "agent",
        entityId: agent._id,
        entityTitle: name,
        payload: { source: "admetos", admetosAgentId: args.agentId },
      });
    }

    const existing = await ctx.db
      .query("admetosAgentTokens")
      .withIndex("by_token_hash", (q) => q.eq("tokenHash", args.tokenHash))
      .unique();
    if (existing) {
      if (existing.agentId !== agent._id) {
        refuse("agent_mismatch", "Token already registered for another agent");
      }
    } else {
      await ctx.db.insert("admetosAgentTokens", {
        tokenHash: args.tokenHash,
        agentId: agent._id,
        scopes,
        expiresAt: args.expiresAt,
        createdAt: now,
      });
    }

    const expired = await ctx.db
      .query("admetosAgentTokens")
      .withIndex("by_expires", (q) => q.lt("expiresAt", now))
      .take(SWEEP);
    for (const row of expired) await ctx.db.delete(row._id);

    return { agentId: agent._id, workspaceId: workspace._id };
  },
});
