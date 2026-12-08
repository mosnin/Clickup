import { v } from "convex/values";
import { internalAction, internalQuery } from "./_generated/server";
import type { QueryCtx } from "./_generated/server";
import type { Doc, Id } from "./_generated/dataModel";
import { internal } from "./_generated/api";
import {
  AGENT_EVENT_TYPES,
  BUS_RETRY_DELAYS_MS,
  type BusFacts,
  BusTokenCache,
  admetosBusConfig,
  buildEnvelope,
  isTraceId,
  newTraceId,
  publishToBus,
} from "./_admetosBus";
import { AGENT_PROOF_SEND_MARGIN_MS } from "./_admetosAgentProof";

// Publishes one Operate event to the Admetos event bus. Scheduled from
// emitEvent() (convex/events.ts) only when the bus is configured and the
// workspace mirrors an Admetos org, so the mutation that caused the event
// never waits on, or fails because of, the bus. Transient failures retry
// with backoff a bounded number of times; refusals are logged and dropped.

const tokens = new BusTokenCache();

/** Runs read for an agent's card: its spend this month and its health. A month with more runs than this reports the spend of the newest. */
const MAX_RUNS_READ = 500;

/**
 * What the card and links need beyond the event row, read when the event is
 * published. The record may be gone by then; the envelope still goes out
 * with what is left (see BusFacts).
 */
async function factsFor(ctx: QueryCtx, event: Doc<"events">): Promise<BusFacts> {
  if (
    event.type === "task.created" ||
    event.type === "task.completed" ||
    event.type === "task.approved"
  ) {
    const id = ctx.db.normalizeId("tasks", event.entityId);
    const task = id ? await ctx.db.get(id) : null;
    if (!task) return {};
    const [status, list] = await Promise.all([
      ctx.db.get(task.statusId),
      ctx.db.get(task.listId),
    ]);
    const first = task.assigneeClerkIds[0];
    const agentId = first ? ctx.db.normalizeId("agents", first) : null;
    return {
      task: {
        category: status?.category,
        dueDate: task.dueDate,
        projectId: list?.parentType === "project" ? list.parentId : undefined,
        agentAssigneeId: agentId && (await ctx.db.get(agentId)) ? agentId : undefined,
        sourceLinks: task.sourceLinks,
      },
    };
  }
  if (AGENT_EVENT_TYPES.has(event.type)) {
    const id = ctx.db.normalizeId("agents", event.entityId);
    const agent = id ? await ctx.db.get(id) : null;
    if (!agent) return {};
    const now = new Date();
    const monthStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
    // Newest first; bounded so a long-lived agent costs one page of reads.
    const runs = await ctx.db
      .query("agentRuns")
      .withIndex("by_agent", (q) => q.eq("agentId", agent._id))
      .order("desc")
      .take(MAX_RUNS_READ);
    const spentUsd = runs
      .filter((r) => r.startedAt >= monthStart)
      .reduce((sum, r) => sum + (r.costUsd && r.costUsd > 0 ? r.costUsd : 0), 0);
    return {
      agent: {
        status: agent.status,
        stopped: agent.stopRequestedAt !== undefined,
        lastSeenAt: agent.lastSeenAt,
        admetosAgentId: agent.admetosAgentId,
        recentRuns: runs.slice(0, 5).map((r) => r.status),
        monthSpendMicros: Math.round(spentUsd * 1_000_000),
        period: `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`,
      },
    };
  }
  if (event.type === "comment.created") {
    const p = (event.payload ?? {}) as { parentType?: string; parentId?: string };
    if (p.parentType !== "task" || !p.parentId) return {};
    const id = ctx.db.normalizeId("tasks", p.parentId);
    const task = id ? await ctx.db.get(id as Id<"tasks">) : null;
    return task ? { parentTaskTitle: task.title } : {};
  }
  return {};
}

export const _event = internalQuery({
  args: { eventId: v.id("events") },
  handler: async (ctx, { eventId }) => {
    const event = await ctx.db.get(eventId);
    if (!event) return null;
    return { event, facts: await factsFor(ctx, event) };
  },
});

export const publish = internalAction({
  args: {
    eventId: v.id("events"),
    orgId: v.string(),
    attempt: v.number(),
    // The acting agent's own Admetos token (ADR 0019), only on the first
    // attempt and only while it has time left (convex/events.ts). Retries
    // never carry it: they publish as `system`.
    agent: v.optional(
      v.object({ id: v.string(), token: v.string(), expiresAt: v.number() }),
    ),
    // The trace of the request from Admetos that caused the event (a bus
    // delivery, an MCP call; convex/_admetosTrace.ts). Retries keep it.
    // Absent, each attempt starts its own trace.
    traceId: v.optional(v.string()),
  },
  handler: async (ctx, { eventId, orgId, attempt, agent, traceId: caused }) => {
    const cfg = admetosBusConfig();
    if (!cfg) return;
    const found = await ctx.runQuery(internal.admetosBus._event, { eventId });
    if (!found) return;
    // Expiring before the bus can check it: send as `system` instead.
    const proof =
      agent && Date.now() < agent.expiresAt - AGENT_PROOF_SEND_MARGIN_MS
        ? agent
        : undefined;
    const envelope = await buildEnvelope(
      found.event,
      orgId,
      found.facts,
      proof ? { admetosAgentId: proof.id } : undefined,
    );
    if (!envelope) return;
    const token = envelope.actortype === "agent" ? proof?.token : undefined;

    const traceId = caused && isTraceId(caused) ? caused : newTraceId();
    const outcome = await publishToBus(
      envelope,
      cfg,
      { fetch, now: Date.now, cache: tokens, traceId },
      token,
    );
    if (outcome.kind === "published") return;
    // The bus refused the agent's proof, or the attempt failed while carrying
    // it: the event still goes out, as `system`, at once for a refusal and
    // after the usual backoff for an outage.
    if (token && outcome.kind === "dropped") {
      console.warn(
        `admetos bus: agent actor refused for ${envelope.type} ${envelope.id} trace=${traceId}: ${outcome.reason}; publishing as system`,
      );
    }
    if (
      (outcome.kind === "retry" || token) &&
      attempt < BUS_RETRY_DELAYS_MS.length
    ) {
      await ctx.scheduler.runAfter(
        outcome.kind === "retry" ? BUS_RETRY_DELAYS_MS[attempt] : 0,
        internal.admetosBus.publish,
        { eventId, orgId, attempt: attempt + 1, ...(caused ? { traceId } : {}) },
      );
      return;
    }
    console.warn(
      `admetos bus: dropped ${envelope.type} ${envelope.id} for ${orgId} trace=${traceId}: ${outcome.reason}`,
    );
  },
});
