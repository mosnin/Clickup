import { ConvexError, v } from "convex/values";
import {
  internalMutation,
  internalQuery,
  mutation,
  query,
} from "./_generated/server";
import type { QueryCtx, MutationCtx } from "./_generated/server";
import type { Doc, Id } from "./_generated/dataModel";
import {
  canAccessSpace,
  requireIdentity,
  requireListAccess,
  requireTaskAccess,
} from "./_authz";
import { visibleEvents } from "./_eventAccess";
import { DEFAULT_DAILY_ACTION_LIMIT } from "./_agentAuth";
import { assertCanCreateAgent } from "./_adminEntitlements";
import { validateWebhookUrl } from "./webhooks";
import { releaseAgentClaims, stopNotice } from "./_agentStop";
import { emitEvent } from "./events";
import {
  blockAdmetosAgent,
  revokeAdmetosAgentTokens,
} from "./_admetosAgentBlock";
import { normalizeCapabilities } from "./capabilities";
import { ORB_PALETTE } from "../src/components/agent-orb/palette";

// Human-facing management of AI agent principals: create/pause/delete
// agents, inspect their keys, and feed the assignee pickers. The agent-
// facing side (key-authenticated) lives in convex/agentApi.ts.

const scopeValidator = {
  parentType: v.union(v.literal("user"), v.literal("workspace")),
  parentId: v.string(),
};

function publicAgent(agent: Doc<"agents">): Omit<Doc<"agents">, "notifySecret"> {
  const { notifySecret: _secret, ...safeAgent } = agent;
  return safeAgent;
}

// Every workspace member may see the fleet and its operational state.
// Persistent credential and governance changes are stricter: only owners and
// admins may manage workspace agents. Personal agents remain self-managed.
async function requireScopeAccess(
  ctx: QueryCtx | MutationCtx,
  parentType: "user" | "workspace",
  parentId: string,
  mode: "read" | "manage",
): Promise<{ subject: string; canManage: boolean }> {
  const identity = await requireIdentity(ctx);
  if (parentType === "user") {
    if (parentId !== identity.subject) throw new ConvexError("Forbidden");
    return { ...identity, canManage: true };
  }
  const membership = await ctx.db
    .query("memberships")
    .withIndex("by_user_and_workspace", (q) =>
      q
        .eq("userClerkId", identity.subject)
        .eq("workspaceId", parentId as Id<"workspaces">),
    )
    .unique();
  if (!membership) throw new ConvexError("Forbidden");
  const canManage =
    membership.role === "owner" || membership.role === "admin";
  if (mode === "manage" && !canManage) {
    throw new ConvexError(
      "Only workspace owners and admins can manage agents",
    );
  }
  return { ...identity, canManage };
}

async function requireAgentReadAccess(
  ctx: QueryCtx | MutationCtx,
  agentId: Id<"agents">,
): Promise<{
  agent: Doc<"agents">;
  subject: string;
  canManage: boolean;
}> {
  const agent = await ctx.db.get(agentId);
  if (!agent) throw new ConvexError("Agent not found");
  const identity = await requireScopeAccess(
    ctx,
    agent.parentType,
    agent.parentId,
    "read",
  );
  return { agent, ...identity };
}

async function requireAgentManageAccess(
  ctx: QueryCtx | MutationCtx,
  agentId: Id<"agents">,
): Promise<{ agent: Doc<"agents">; subject: string }> {
  const agent = await ctx.db.get(agentId);
  if (!agent) throw new ConvexError("Agent not found");
  const identity = await requireScopeAccess(
    ctx,
    agent.parentType,
    agent.parentId,
    "manage",
  );
  return { agent, subject: identity.subject };
}

// ── Queries ────────────────────────────────────────────────────────────

// Fleet-level spend across every agent the caller can see: total cost and
// tokens over 7/30 days plus the top spenders. Cost visibility is
// table-stakes for teams running a real agent fleet.
export const fleetSpend = query({
  args: {},
  handler: async (ctx) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) return null;

    // Same visibility set as listForCurrentUser: personal + member workspaces.
    const memberships = await ctx.db
      .query("memberships")
      .withIndex("by_user", (q) => q.eq("userClerkId", identity.subject))
      .collect();
    const scopes: { parentType: "user" | "workspace"; parentId: string }[] = [
      { parentType: "user", parentId: identity.subject },
      ...memberships.map((m) => ({
        parentType: "workspace" as const,
        parentId: m.workspaceId as string,
      })),
    ];

    const agents = (
      await Promise.all(
        scopes.map((s) =>
          ctx.db
            .query("agents")
            .withIndex("by_parent", (q) =>
              q.eq("parentType", s.parentType).eq("parentId", s.parentId),
            )
            .collect(),
        ),
      )
    ).flat();

    const now = Date.now();
    const d7 = now - 7 * 24 * 60 * 60 * 1000;
    const d30 = now - 30 * 24 * 60 * 60 * 1000;

    let cost7 = 0;
    let cost30 = 0;
    let tokens7 = 0;
    let runs7 = 0;
    const perAgent = new Map<
      string,
      {
        agentId: string;
        admetosAgentId?: string;
        name: string;
        emoji?: string;
        cost: number;
      }
    >();

    for (const agent of agents) {
      const runs = await ctx.db
        .query("agentRuns")
        .withIndex("by_agent", (q) => q.eq("agentId", agent._id))
        .collect();
      for (const r of runs) {
        if (r.startedAt >= d30) cost30 += r.costUsd ?? 0;
        if (r.startedAt >= d7) {
          cost7 += r.costUsd ?? 0;
          tokens7 += r.tokensUsed ?? 0;
          runs7 += 1;
          const cur = perAgent.get(agent._id) ?? {
            agentId: agent._id,
            admetosAgentId: agent.admetosAgentId,
            name: agent.name,
            emoji: agent.emoji,
            cost: 0,
          };
          cur.cost += r.costUsd ?? 0;
          perAgent.set(agent._id, cur);
        }
      }
    }

    const topSpenders = [...perAgent.values()]
      .filter((a) => a.cost > 0)
      .sort((a, b) => b.cost - a.cost)
      .slice(0, 5);

    return {
      agentCount: agents.length,
      cost7: Math.round(cost7 * 100) / 100,
      cost30: Math.round(cost30 * 100) / 100,
      tokens7,
      runs7,
      topSpenders,
    };
  },
});

// All agents visible to the current user: personal ones plus one group per
// workspace membership. Powers the Agents HQ page.
// Every agent's chosen face colour the caller can see, keyed for lookup by
// Operate id and Admetos id, so a face drawn anywhere wears it. Only the
// colour leaves: the dashboard reads this once (AgentColors).
export const orbColors = query({
  args: {},
  handler: async (ctx) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) return [];
    const scopes: { parentType: "user" | "workspace"; parentId: string }[] = [
      { parentType: "user", parentId: identity.subject },
    ];
    const memberships = await ctx.db
      .query("memberships")
      .withIndex("by_user", (q) => q.eq("userClerkId", identity.subject))
      .collect();
    for (const m of memberships) scopes.push({ parentType: "workspace", parentId: m.workspaceId });
    const out: { id: string; admetosAgentId?: string; orbColor: string }[] = [];
    for (const scope of scopes) {
      const agents = await ctx.db
        .query("agents")
        .withIndex("by_parent", (q) =>
          q.eq("parentType", scope.parentType).eq("parentId", scope.parentId),
        )
        .collect();
      for (const a of agents) {
        if (a.orbColor) out.push({ id: a._id, admetosAgentId: a.admetosAgentId, orbColor: a.orbColor });
      }
    }
    return out;
  },
});

export const listForCurrentUser = query({
  args: {},
  handler: async (ctx) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) return null;

    const personal = (
      await ctx.db
      .query("agents")
      .withIndex("by_parent", (q) =>
        q.eq("parentType", "user").eq("parentId", identity.subject),
      )
      .collect()
    ).map(publicAgent);

    const memberships = await ctx.db
      .query("memberships")
      .withIndex("by_user", (q) => q.eq("userClerkId", identity.subject))
      .collect();
    const workspaces = [];
    for (const m of memberships) {
      const ws = await ctx.db.get(m.workspaceId);
      if (!ws) continue;
      const agents = (
        await ctx.db
        .query("agents")
        .withIndex("by_parent", (q) =>
          q.eq("parentType", "workspace").eq("parentId", m.workspaceId),
        )
        .collect()
      ).map(publicAgent);
      workspaces.push({
        workspaceId: m.workspaceId,
        workspaceName: ws.name,
        canManageAgents: m.role === "owner" || m.role === "admin",
        agents,
      });
    }
    return { personal, workspaces };
  },
});

// Current task titles for the "Now" line on agent cards, resolved in one
// query so the UI doesn't fetch per agent. Access-checked per task.
export const currentTaskTitles = query({
  args: { taskIds: v.array(v.id("tasks")) },
  handler: async (ctx, { taskIds }) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) return {};
    const out: Record<string, string> = {};
    for (const id of taskIds) {
      try {
        const { task } = await requireTaskAccess(ctx, id);
        out[id] = task.title;
      } catch {
        // skip inaccessible tasks
      }
    }
    return out;
  },
});

// Everything the agent detail page needs in one subscription: the agent,
// its recent runs, today's action usage, its recent events, and the tasks
// it currently claims or is assigned.
export const detail = query({
  args: { agentId: v.id("agents") },
  handler: async (ctx, { agentId }) => {
    let agent;
    let canManage;
    let subject;
    try {
      ({ agent, canManage, subject } = await requireAgentReadAccess(
        ctx,
        agentId,
      ));
    } catch {
      return null;
    }

    const runs = await ctx.db
      .query("agentRuns")
      .withIndex("by_agent", (q) => q.eq("agentId", agentId))
      .order("desc")
      .take(25);

    const day = new Date().toISOString().slice(0, 10);
    const usage = await ctx.db
      .query("agentUsage")
      .withIndex("by_agent_day", (q) => q.eq("agentId", agentId).eq("day", day))
      .unique();

    // An agent works wherever its own governance lets it, private spaces
    // included; whoever reads its page sees only what they could open.
    const events = await visibleEvents(
      ctx,
      subject,
      await ctx.db
        .query("events")
        .withIndex("by_actor", (q) =>
          q.eq("actorType", "agent").eq("actorId", agentId),
        )
        .order("desc")
        .take(50),
    );

    const deliveries = await ctx.db
      .query("agentPingDeliveries")
      .withIndex("by_agent", (q) => q.eq("agentId", agentId))
      .order("desc")
      .take(25);

    // Tasks in the agent's scope it claims or is assigned to. Full walk of
    // scope tasks via events would miss quiet assignments, so scan the
    // scope's lists (same tradeoff as reports).
    const claimed: { taskId: Id<"tasks">; listId: Id<"lists">; title: string }[] = [];
    const assigned: typeof claimed = [];
    const spaces = await ctx.db
      .query("spaces")
      .withIndex("by_parent", (q) =>
        q.eq("parentType", agent.parentType).eq("parentId", agent.parentId),
      )
      .collect();
    for (const space of spaces) {
      if (!(await canAccessSpace(ctx, space, { subject }))) continue;
      const parents: { type: "space" | "project"; id: string }[] = [
        { type: "space", id: space._id },
      ];
      const projects = await ctx.db
        .query("projects")
        .withIndex("by_space", (q) => q.eq("spaceId", space._id))
        .collect();
      for (const f of projects) parents.push({ type: "project", id: f._id });
      for (const p of parents) {
        const lists = await ctx.db
          .query("lists")
          .withIndex("by_parent", (q) =>
            q.eq("parentType", p.type).eq("parentId", p.id),
          )
          .collect();
        for (const l of lists) {
          const tasks = await ctx.db
            .query("tasks")
            .withIndex("by_list", (q) => q.eq("listId", l._id))
            .collect();
          for (const t of tasks) {
            const row = { taskId: t._id, listId: l._id, title: t.title };
            if (t.claimedByActorId === agentId) claimed.push(row);
            if (t.assigneeClerkIds.includes(agentId)) {
              const status = await ctx.db.get(t.statusId);
              if (
                status?.category !== "complete" &&
                status?.category !== "closed"
              ) {
                assigned.push(row);
              }
            }
          }
        }
      }
    }

    return {
      agent: publicAgent(agent),
      canManage,
      hasNotifySecret: Boolean(agent.notifySecret),
      runs,
      usageToday: usage?.count ?? 0,
      usageLimit: agent.dailyActionLimit ?? DEFAULT_DAILY_ACTION_LIMIT,
      // Money, beside the actions it was always shown without. `null` limit
      // means uncapped — a real state, and different from a limit of zero.
      spendTodayUsd: usage?.spendUsd ?? 0,
      spendLimitUsd: agent.dailySpendUsdLimit ?? null,
      events,
      deliveries,
      claimed,
      assigned,
    };
  },
});

// Assignee-picker options for a list: human members of the list's scope
// plus agents in the same scope. Both sides share the shape the picker
// needs; `kind` tells them apart.
export const listAssignableForList = query({
  args: { listId: v.id("lists") },
  handler: async (ctx, { listId }) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) return [];
    let space;
    try {
      ({ space } = await requireListAccess(ctx, listId));
    } catch {
      return [];
    }

    const options: {
      id: string;
      name: string;
      kind: "user" | "agent";
      imageUrl?: string;
      emoji?: string;
    }[] = [];

    if (space.parentType === "user") {
      const user = await ctx.db
        .query("users")
        .withIndex("by_clerk_id", (q) => q.eq("clerkId", space.parentId))
        .unique();
      if (user) {
        options.push({
          id: user.clerkId,
          name: user.name ?? user.email,
          kind: "user",
          imageUrl: user.imageUrl,
        });
      }
    } else {
      const memberships = await ctx.db
        .query("memberships")
        .withIndex("by_workspace", (q) =>
          q.eq("workspaceId", space.parentId as Id<"workspaces">),
        )
        .collect();
      for (const m of memberships) {
        const user = await ctx.db
          .query("users")
          .withIndex("by_clerk_id", (q) => q.eq("clerkId", m.userClerkId))
          .unique();
        if (user) {
          options.push({
            id: user.clerkId,
            name: user.name ?? user.email,
            kind: "user",
            imageUrl: user.imageUrl,
          });
        }
      }
    }

    const agents = await ctx.db
      .query("agents")
      .withIndex("by_parent", (q) =>
        q.eq("parentType", space.parentType).eq("parentId", space.parentId),
      )
      .collect();
    for (const a of agents) {
      options.push({ id: a._id, name: a.name, kind: "agent", emoji: a.emoji });
    }
    return options;
  },
});

// Agents of one workspace (id/name/emoji only) — merged into name maps by
// Reports and other member-keyed UI so agent actors don't render as
// "Unknown".
export const listForWorkspace = query({
  args: { workspaceId: v.id("workspaces") },
  handler: async (ctx, { workspaceId }) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) return [];
    const member = await ctx.db
      .query("memberships")
      .withIndex("by_user_and_workspace", (q) =>
        q.eq("userClerkId", identity.subject).eq("workspaceId", workspaceId),
      )
      .unique();
    if (!member) return [];
    const agents = await ctx.db
      .query("agents")
      .withIndex("by_parent", (q) =>
        q.eq("parentType", "workspace").eq("parentId", workspaceId),
      )
      .collect();
    return agents.map((a) => ({ _id: a._id, name: a.name, emoji: a.emoji }));
  },
});

// Last-7-days analytics for one agent: throughput, run outcomes, cost,
// and time logged. Powers the stat tiles on the agent detail page.
/**
 * The run currently unfolding on a task, for the person watching it.
 *
 * This is the read side of the AG-UI-shaped stream: the run document carries
 * its steps, live state and narration, and because this is an ordinary Convex
 * subscription, every event the agent emits repaints the watcher without any
 * further machinery. Null when nothing is live — the theater simply isn't
 * there when there is no performance.
 */
export const liveRunForTask = query({
  args: { taskId: v.id("tasks") },
  handler: async (ctx, { taskId }) => {
    try {
      await requireTaskAccess(ctx, taskId);
    } catch {
      return null;
    }
    const runs = await ctx.db
      .query("agentRuns")
      .withIndex("by_task", (q) => q.eq("taskId", taskId))
      .order("desc")
      .take(5);
    const live = runs.find((r) => r.status === "running");
    if (!live) return null;
    const agent = await ctx.db.get(live.agentId);
    return {
      runId: live._id,
      agentName: agent?.name ?? "An agent",
      title: live.title,
      startedAt: live.startedAt,
      steps: live.steps ?? [],
      liveState: (live.liveState ?? null) as Record<string, unknown> | null,
      lastNarration: live.lastNarration ?? null,
      narratedAt: live.narratedAt ?? null,
    };
  },
});

export const stats = query({
  args: { agentId: v.id("agents") },
  handler: async (ctx, { agentId }) => {
    try {
      await requireAgentReadAccess(ctx, agentId);
    } catch {
      return null;
    }
    const since = Date.now() - 7 * 24 * 60 * 60 * 1000;

    const recentEvents = await ctx.db
      .query("events")
      .withIndex("by_actor", (q) =>
        q.eq("actorType", "agent").eq("actorId", agentId),
      )
      .order("desc")
      .take(500);
    let completed = 0;
    let created = 0;
    let comments = 0;
    for (const e of recentEvents) {
      if (e.createdAt < since) break;
      if (e.type === "task.completed") completed++;
      else if (e.type === "task.created") created++;
      else if (e.type === "comment.created") comments++;
    }

    const runs = await ctx.db
      .query("agentRuns")
      .withIndex("by_agent", (q) => q.eq("agentId", agentId))
      .order("desc")
      .take(200);
    let runsSucceeded = 0;
    let runsFailed = 0;
    let runMsTotal = 0;
    let runMsCount = 0;
    let tokensUsed = 0;
    let costUsd = 0;
    for (const r of runs) {
      if (r.startedAt < since) break;
      if (r.status === "succeeded") runsSucceeded++;
      if (r.status === "failed") runsFailed++;
      if (r.finishedAt !== undefined) {
        runMsTotal += r.finishedAt - r.startedAt;
        runMsCount++;
      }
      tokensUsed += r.tokensUsed ?? 0;
      costUsd += r.costUsd ?? 0;
    }

    const entries = await ctx.db
      .query("timeEntries")
      .withIndex("by_user_started", (q) =>
        q.eq("userClerkId", agentId).gt("startedAt", since),
      )
      .collect();
    const timeLoggedMs = entries.reduce((n, e) => n + (e.durationMs ?? 0), 0);

    return {
      completed7d: completed,
      created7d: created,
      comments7d: comments,
      runsSucceeded7d: runsSucceeded,
      runsFailed7d: runsFailed,
      avgRunMs: runMsCount > 0 ? Math.round(runMsTotal / runMsCount) : null,
      tokensUsed7d: tokensUsed,
      costUsd7d: Math.round(costUsd * 100) / 100,
      timeLoggedMs7d: timeLoggedMs,
    };
  },
});

// Key metadata (never the key itself) for the management UI.
export const listKeys = query({
  args: { agentId: v.id("agents") },
  handler: async (ctx, { agentId }) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) return [];
    try {
      await requireAgentManageAccess(ctx, agentId);
    } catch {
      return [];
    }
    const keys = await ctx.db
      .query("agentKeys")
      .withIndex("by_agent", (q) => q.eq("agentId", agentId))
      .collect();
    const now = Date.now();
    return keys.map((k) => ({
      _id: k._id,
      keyPrefix: k.keyPrefix,
      createdAt: k.createdAt,
      revokedAt: k.revokedAt,
      lastUsedAt: k.lastUsedAt,
      expiresAt: k.expiresAt,
      source: k.source,
      // Device-grant keys die at expiresAt even when revokedAt is unset.
      // Surfacing that here is what stops the panel presenting a corpse
      // as "never used" with a Revoke button.
      expired:
        k.source === "device"
          ? k.expiresAt === undefined || k.expiresAt <= now
          : k.expiresAt !== undefined && k.expiresAt <= now,
    }));
  },
});

// ── Mutations ──────────────────────────────────────────────────────────

export const create = mutation({
  args: {
    name: v.string(),
    description: v.optional(v.string()),
    emoji: v.optional(v.string()),
    capabilities: v.optional(v.array(v.string())),
    ...scopeValidator,
  },
  handler: async (ctx, args) => {
    const identity = await requireScopeAccess(
      ctx,
      args.parentType,
      args.parentId,
      "manage",
    );
    if (!args.name.trim()) throw new ConvexError("Agent name is required");
    await assertCanCreateAgent(ctx, args.parentType, args.parentId);
    const capabilities = normalizeCapabilities(
      args.capabilities,
      "capabilities",
    );
    const agentId = await ctx.db.insert("agents", {
      name: args.name.trim(),
      description: args.description,
      emoji: args.emoji,
      capabilities: capabilities.length > 0 ? capabilities : undefined,
      parentType: args.parentType,
      parentId: args.parentId,
      status: "active",
      createdByClerkId: identity.subject,
      createdAt: Date.now(),
    });
    await emitEvent(ctx, {
      scopeType: args.parentType,
      scopeId: args.parentId,
      type: "agent.created",
      actor: { type: "user", id: identity.subject, name: "A teammate" },
      entityType: "agent",
      entityId: agentId,
      entityTitle: args.name.trim(),
    });
    return agentId;
  },
});

export const update = mutation({
  args: {
    agentId: v.id("agents"),
    name: v.optional(v.string()),
    description: v.optional(v.string()),
    emoji: v.optional(v.string()),
    status: v.optional(v.union(v.literal("active"), v.literal("paused"))),
    role: v.optional(v.union(v.literal("member"), v.literal("readonly"))),
    capabilities: v.optional(v.union(v.array(v.string()), v.null())),
    maxConcurrentTasks: v.optional(v.union(v.number(), v.null())),
    allowedListIds: v.optional(v.union(v.array(v.id("lists")), v.null())),
    dailyActionLimit: v.optional(v.union(v.number(), v.null())),
    dailySpendUsdLimit: v.optional(v.union(v.number(), v.null())),
    notifyUrl: v.optional(v.union(v.string(), v.null())),
    notifySecret: v.optional(v.union(v.string(), v.null())),
    /** A name from ORB_PALETTE, or null for the colour the agent's seed hashes to. */
    orbColor: v.optional(v.union(v.string(), v.null())),
  },
  handler: async (ctx, args) => {
    const { subject } = await requireAgentManageAccess(ctx, args.agentId);
    const before = await ctx.db.get(args.agentId);
    const patch: Record<string, unknown> = {};
    if (args.name !== undefined && args.name.trim()) {
      patch.name = args.name.trim();
    }
    if (args.description !== undefined) patch.description = args.description;
    if (args.emoji !== undefined) patch.emoji = args.emoji;
    if (args.status !== undefined) patch.status = args.status;
    if (args.role !== undefined) patch.role = args.role;
    if (args.capabilities !== undefined) {
      const capabilities = normalizeCapabilities(
        args.capabilities ?? [],
        "capabilities",
      );
      patch.capabilities = capabilities.length > 0 ? capabilities : undefined;
    }
    if (args.maxConcurrentTasks !== undefined) {
      if (
        args.maxConcurrentTasks !== null &&
        (!Number.isInteger(args.maxConcurrentTasks) ||
          args.maxConcurrentTasks < 1 ||
          args.maxConcurrentTasks > 20)
      ) {
        throw new ConvexError("maxConcurrentTasks must be an integer from 1-20");
      }
      patch.maxConcurrentTasks = args.maxConcurrentTasks ?? undefined;
    }
    if (args.allowedListIds !== undefined) {
      // An empty array is semantically identical to "unrestricted" in the
      // UI, but _agentAuth's checks key off `=== undefined` specifically —
      // storing [] verbatim would silently brick the agent (every list and
      // every structure op refused). Normalize any empty/null value to
      // undefined so [] can never be persisted.
      patch.allowedListIds =
        args.allowedListIds && args.allowedListIds.length > 0
          ? args.allowedListIds
          : undefined;
    }
    if (args.dailyActionLimit !== undefined) {
      if (args.dailyActionLimit !== null && args.dailyActionLimit < 1) {
        throw new ConvexError("dailyActionLimit must be positive");
      }
      patch.dailyActionLimit = args.dailyActionLimit ?? undefined;
    }
    if (args.dailySpendUsdLimit !== undefined) {
      // Zero is refused rather than stored: a ceiling of exactly nothing
      // halts the agent on its first action, which reads as the agent being
      // broken. Somebody who means that pauses the agent.
      if (
        args.dailySpendUsdLimit !== null &&
        (!Number.isFinite(args.dailySpendUsdLimit) ||
          args.dailySpendUsdLimit <= 0)
      ) {
        throw new ConvexError("Daily spend limit must be more than $0");
      }
      patch.dailySpendUsdLimit = args.dailySpendUsdLimit ?? undefined;
    }
    if (args.notifyUrl !== undefined) {
      if (args.notifyUrl) validateWebhookUrl(args.notifyUrl);
      patch.notifyUrl = args.notifyUrl || undefined;
    }
    if (args.notifySecret !== undefined) {
      patch.notifySecret = args.notifySecret || undefined;
    }
    if (args.orbColor !== undefined) {
      if (args.orbColor !== null && !ORB_PALETTE.some((s) => s.name === args.orbColor)) {
        throw new ConvexError("Pick a colour from the palette");
      }
      patch.orbColor = args.orbColor ?? undefined;
    }
    await ctx.db.patch(args.agentId, patch);
    // A pause or a resume is a fact others read (the activity feed, and the
    // Admetos agent registry through the bus): say it happened.
    if (before && args.status !== undefined && args.status !== before.status) {
      await emitEvent(ctx, {
        scopeType: before.parentType,
        scopeId: before.parentId,
        type: args.status === "paused" ? "agent.paused" : "agent.resumed",
        actor: { type: "user", id: subject, name: "A teammate" },
        entityType: "agent",
        entityId: before._id,
        entityTitle: (patch.name as string | undefined) ?? before.name,
      });
    }
  },
});

export const remove = mutation({
  args: { agentId: v.id("agents") },
  handler: async (ctx, { agentId }) => {
    const agent = await ctx.db.get(agentId);
    if (!agent) return;
    const { subject } = await requireAgentManageAccess(ctx, agentId);
    // An agent Govern vouches for would be provisioned again by its next
    // Admetos token; the block is what makes this removal stick.
    if (agent.admetosAgentId && agent.parentType === "workspace") {
      await blockAdmetosAgent(ctx, {
        workspaceId: agent.parentId as Id<"workspaces">,
        admetosAgentId: agent.admetosAgentId,
        reason: "removed",
        blockedBy: subject,
      });
    }
    await revokeAdmetosAgentTokens(ctx, agentId);
    // The registry's record of it ends too (ADR 0055): a tombstone, not a silence.
    await emitEvent(ctx, {
      scopeType: agent.parentType,
      scopeId: agent.parentId,
      type: "agent.removed",
      actor: { type: "user", id: subject, name: "A teammate" },
      entityType: "agent",
      entityId: agent._id,
      entityTitle: agent.name,
    });
    const keys = await ctx.db
      .query("agentKeys")
      .withIndex("by_agent", (q) => q.eq("agentId", agentId))
      .collect();
    for (const k of keys) await ctx.db.delete(k._id);
    // Webhook subscriptions the agent registered die with it.
    const subs = await ctx.db
      .query("webhookSubscriptions")
      .withIndex("by_owner", (q) =>
        q.eq("ownerType", "agent").eq("ownerId", agentId),
      )
      .collect();
    for (const s of subs) await ctx.db.delete(s._id);
    const runs = await ctx.db
      .query("agentRuns")
      .withIndex("by_agent", (q) => q.eq("agentId", agentId))
      .collect();
    for (const r of runs) await ctx.db.delete(r._id);
    const usage = await ctx.db
      .query("agentUsage")
      .withIndex("by_agent_day", (q) => q.eq("agentId", agentId))
      .collect();
    for (const u of usage) await ctx.db.delete(u._id);

    // Strip the agent's id from live task state so no "Unknown" chips
    // linger: unassign it everywhere and release any claims it holds.
    const claimed = await ctx.db
      .query("tasks")
      .withIndex("by_claimed", (q) => q.eq("claimedByActorId", agentId))
      .collect();
    for (const t of claimed) {
      await ctx.db.patch(t._id, {
        claimedByActorId: undefined,
        claimedAt: undefined,
      });
    }
    const spaces = await ctx.db
      .query("spaces")
      .withIndex("by_parent", (q) =>
        q.eq("parentType", agent.parentType).eq("parentId", agent.parentId),
      )
      .collect();
    for (const space of spaces) {
      if (!(await canAccessSpace(ctx, space, { subject }))) continue;
      const parents: { type: "space" | "project"; id: string }[] = [
        { type: "space", id: space._id },
      ];
      const projects = await ctx.db
        .query("projects")
        .withIndex("by_space", (q) => q.eq("spaceId", space._id))
        .collect();
      for (const f of projects) parents.push({ type: "project", id: f._id });
      for (const p of parents) {
        const lists = await ctx.db
          .query("lists")
          .withIndex("by_parent", (q) =>
            q.eq("parentType", p.type).eq("parentId", p.id),
          )
          .collect();
        for (const l of lists) {
          const tasks = await ctx.db
            .query("tasks")
            .withIndex("by_list", (q) => q.eq("listId", l._id))
            .collect();
          for (const t of tasks) {
            if (t.assigneeClerkIds.includes(agentId)) {
              await ctx.db.patch(t._id, {
                assigneeClerkIds: t.assigneeClerkIds.filter(
                  (a) => a !== agentId,
                ),
              });
            }
          }
        }
      }
    }
    // Its unread mentions are meaningless without the agent.
    const mentions = await ctx.db
      .query("mentions")
      .withIndex("by_user", (q) => q.eq("mentionedClerkId", agentId))
      .collect();
    for (const m of mentions) await ctx.db.delete(m._id);

    await ctx.db.delete(agentId);
  },
});

/**
 * Let a removed Admetos agent back in: its next agent token provisions it
 * again (read-only, like any first arrival). Owners and admins only.
 */
export const unblockAdmetosAgent = mutation({
  args: { workspaceId: v.id("workspaces"), admetosAgentId: v.string() },
  handler: async (ctx, { workspaceId, admetosAgentId }) => {
    await requireScopeAccess(ctx, "workspace", workspaceId, "manage");
    const rows = await ctx.db
      .query("admetosAgentBlocks")
      .withIndex("by_workspace_agent", (q) =>
        q.eq("workspaceId", workspaceId).eq("admetosAgentId", admetosAgentId),
      )
      .collect();
    for (const row of rows) await ctx.db.delete(row._id);
    return { unblocked: rows.length > 0 };
  },
});

export const revokeKey = mutation({
  args: { keyId: v.id("agentKeys") },
  handler: async (ctx, { keyId }) => {
    const key = await ctx.db.get(keyId);
    if (!key) return;
    await requireAgentManageAccess(ctx, key.agentId);
    await ctx.db.patch(keyId, { revokedAt: Date.now() });
  },
});

// ── Internal (used by the key-creation action) ─────────────────────────

export const _assertManageAccess = internalQuery({
  args: { agentId: v.id("agents") },
  handler: async (ctx, { agentId }) => {
    const { agent } = await requireAgentManageAccess(ctx, agentId);
    return { agentName: agent.name };
  },
});

export const _storeKey = internalMutation({
  args: {
    agentId: v.id("agents"),
    keyHash: v.string(),
    keyPrefix: v.string(),
  },
  handler: async (ctx, args) => {
    await ctx.db.insert("agentKeys", {
      agentId: args.agentId,
      keyHash: args.keyHash,
      keyPrefix: args.keyPrefix,
      createdAt: Date.now(),
      source: "human",
    });
  },
});

/**
 * Stop an agent now, and say why.
 *
 * The button somebody reaches for when a fleet is going wrong, and the reason
 * it is not just `status: "paused"`: a pause is a state ("off until further
 * notice"), a stop is about the work in flight. It refuses further writes,
 * releases the claims the agent is holding so that work is not stranded
 * behind something that has been told to do nothing, and reaches the agent
 * over the wake channel instead of waiting to surface as a refusal on its
 * next write.
 *
 * The reason is required, and travels to the agent. "Stopped" with no cause
 * is the message that makes people distrust their own controls.
 */
export const requestStop = mutation({
  args: { agentId: v.id("agents"), reason: v.string() },
  handler: async (ctx, { agentId, reason }) => {
    const { agent, subject } = await requireAgentManageAccess(ctx, agentId);
    const trimmed = reason.trim().slice(0, 300);
    if (!trimmed) throw new ConvexError("Say why you're stopping this agent");

    const now = Date.now();
    await ctx.db.patch(agentId, {
      stopRequestedAt: now,
      stopReason: trimmed,
      stopRequestedBy: subject,
    });
    const released = await releaseAgentClaims(ctx, agent);
    await stopNotice(ctx, agent, { reason: trimmed, source: "human" });
    await emitEvent(ctx, {
      scopeType: agent.parentType,
      scopeId: agent.parentId,
      type: "agent.stopped",
      actor: { type: "user", id: subject, name: "A teammate" },
      entityType: "agent",
      entityId: agent._id,
      entityTitle: agent.name,
    });
    return { released };
  },
});

/** Lift a stop. A stop nobody can clear is a pause with a worse name. */
export const clearStop = mutation({
  args: { agentId: v.id("agents") },
  handler: async (ctx, { agentId }) => {
    const { agent, subject } = await requireAgentManageAccess(ctx, agentId);
    if (agent.stopRequestedAt === undefined) return;
    await ctx.db.patch(agentId, {
      stopRequestedAt: undefined,
      stopReason: undefined,
      stopRequestedBy: undefined,
    });
    await emitEvent(ctx, {
      scopeType: agent.parentType,
      scopeId: agent.parentId,
      type: "agent.resumed",
      actor: { type: "user", id: subject, name: "A teammate" },
      entityType: "agent",
      entityId: agent._id,
      entityTitle: agent.name,
    });
  },
});
