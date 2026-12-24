import { getSpaceForList } from "./_authz";
import { workState } from "./_admetosObjects";
import { v } from "convex/values";
import { internalAction, internalMutation, internalQuery } from "./_generated/server";
import type { ActionCtx, QueryCtx } from "./_generated/server";
import type { Doc, Id } from "./_generated/dataModel";
import { internal } from "./_generated/api";
import {
  ADMETOS_EVENT_TYPES,
  AGENT_EVENT_TYPES,
  type AdmetosBusConfig,
  type BusFacts,
  BusTokenCache,
  type PublishOutcome,
  admetosBusConfig,
  buildEnvelope,
  busEventId,
  isTraceId,
  newTraceId,
  publishToBus,
} from "./_admetosBus";
import { AGENT_PROOF_SEND_MARGIN_MS } from "./_admetosAgentProof";
import {
  DEAD_RETENTION_MS,
  DRAIN_LIMIT,
  FIRST_ATTEMPT_CLAIM,
  SENT_RETENTION_MS,
  claimDelivery,
  claimToken,
  newDelivery,
  redriveDelivery,
  settleDelivery,
  type DeliveryState,
  type PublishVerdict,
} from "./_admetosOutbox";

// Operate's way to the Admetos event bus (Admetos ADR 0060). emitEvent()
// (convex/events.ts) writes an admetosOutbox row in the mutation that made
// the change, only when the bus is configured and the workspace mirrors an
// Admetos org, and schedules the first attempt (`publish`), so the mutation
// never waits on, or fails because of, the bus. Each attempt builds the
// envelope from the event as it reads now, publishes it, and settles the
// row: sent, retried on the delivery contract's backoff by the cron drain
// (`drain`, every minute, which also takes any row a crashed attempt left
// behind once its lease lapses), or a dead letter after eight attempts, or
// at once on a refusal. Dead letters are an operator's: `npx convex run
// admetosBus:deadLetters` lists them and `npx convex run admetosBus:redrive
// '{"eventId":"<bus event id>"}'` puts one back with the same envelope id.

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
    event.type === "task.status_changed" ||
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
  args: { eventId: v.id("events"), expectedOrg: v.optional(v.string()) },
  handler: async (ctx, { eventId, expectedOrg }) => {
    const event = await ctx.db.get(eventId);
    if (!event) return null;
    // Do not enrich a queued public event from a private or moved task.
    if (event.taskVersion !== undefined) {
      const space = event.spaceId && await ctx.db.get(event.spaceId);
      if (!space || space.private || space.parentType !== "workspace" || space.parentId !== event.scopeId) return null;
      const ws = ctx.db.normalizeId("workspaces", space.parentId);
      if (!ws || (await ctx.db.get(ws))?.admetosOrgId !== expectedOrg) return null;
      const id = ctx.db.normalizeId("tasks", event.entityId);
      const task = id && await ctx.db.get(id);
      if (task) {
        const list = await ctx.db.get(task.listId);
        if (!list || task.listId !== event.listId || (await getSpaceForList(ctx, list))?._id !== event.spaceId) return null;
      }
    }
    return { event, facts: await factsFor(ctx, event) };
  },
});

// ── The outbox ─────────────────────────────────────────────────────────────

const verdict = v.union(v.literal("published"), v.literal("retry"), v.literal("dead"));

function deliveryOf(row: Doc<"admetosOutbox">): DeliveryState {
  return {
    status: row.status,
    attempts: row.attempts,
    nextAttemptAt: row.nextAttemptAt,
    claimId: row.claimId,
    lastError: row.lastError,
    sentAt: row.sentAt,
    deadAt: row.deadAt,
    redrivenAt: row.redrivenAt,
  };
}

/** A claimed row, as an attempt needs it. */
type ClaimedRow = {
  id: Id<"admetosOutbox">;
  eventId: Id<"events">;
  orgId: string;
  traceId?: string;
};

const claimed = (row: Doc<"admetosOutbox">): ClaimedRow => ({
  id: row._id,
  eventId: row.eventId,
  orgId: row.orgId,
  ...(row.traceId ? { traceId: row.traceId } : {}),
});

/** The row the first attempt holds, while it still holds it. */
export const _heldByFirst = internalQuery({
  args: { id: v.id("admetosOutbox") },
  handler: async (ctx, { id }): Promise<ClaimedRow | null> => {
    const row = await ctx.db.get(id);
    if (!row || row.status !== "pending" || row.claimId !== FIRST_ATTEMPT_CLAIM) return null;
    return claimed(row);
  },
});

/** Lease up to `limit` due rows to `claimId`. */
export const _claimDue = internalMutation({
  args: { now: v.number(), claimId: v.string(), limit: v.number() },
  handler: async (ctx, { now, claimId, limit }): Promise<ClaimedRow[]> => {
    const due = await ctx.db
      .query("admetosOutbox")
      .withIndex("by_status_due", (q) => q.eq("status", "pending").lte("nextAttemptAt", now))
      .take(limit);
    const out: ClaimedRow[] = [];
    for (const row of due) {
      const next = claimDelivery(deliveryOf(row), now, claimId);
      if (!next) continue;
      await ctx.db.patch(row._id, { claimId, nextAttemptAt: next.nextAttemptAt, updatedAt: now });
      out.push(claimed(row));
    }
    return out;
  },
});

/** Record one attempt, if `claimId` still holds the row. */
export const _settle = internalMutation({
  args: {
    id: v.id("admetosOutbox"),
    claimId: v.string(),
    verdict,
    now: v.number(),
    error: v.optional(v.string()),
    busEventId: v.optional(v.string()),
    subject: v.optional(v.string()),
    traceId: v.string(),
  },
  handler: async (ctx, { id, claimId, verdict, now, error, busEventId, subject, traceId }) => {
    const row = await ctx.db.get(id);
    if (!row) return;
    const next = settleDelivery(deliveryOf(row), claimId, verdict, now, error);
    if (!next) return;
    await ctx.db.patch(id, {
      ...next,
      ...(busEventId ? { busEventId } : {}),
      ...(subject ? { subject } : {}),
      updatedAt: now,
    });
    if (next.status === "dead") {
      // Names the trace, so the attempt can be found on the Admetos side.
      console.warn(
        `admetos bus: dead letter ${row.type} ${busEventId ?? row.busEventId ?? row.eventId} for ${row.orgId} trace=${traceId} after ${next.attempts} attempts: ${next.lastError ?? ""}`,
      );
    }
  },
});

/** The event is gone or no longer one Operate publishes: nothing to report. */
export const _discard = internalMutation({
  args: { id: v.id("admetosOutbox"), claimId: v.string() },
  handler: async (ctx, { id, claimId }) => {
    const row = await ctx.db.get(id);
    if (row && row.status === "pending" && row.claimId === claimId) await ctx.db.delete(id);
  },
});

/** Sent rows after a week, dead letters after thirty days. Bounded per call. */
export const _prune = internalMutation({
  args: { now: v.number() },
  handler: async (ctx, { now }) => {
    const sent = await ctx.db
      .query("admetosOutbox")
      .withIndex("by_status_updated", (q) => q.eq("status", "sent").lt("updatedAt", now - SENT_RETENTION_MS))
      .take(100);
    const dead = await ctx.db
      .query("admetosOutbox")
      .withIndex("by_status_updated", (q) => q.eq("status", "dead").lt("updatedAt", now - DEAD_RETENTION_MS))
      .take(100);
    for (const row of [...sent, ...dead]) await ctx.db.delete(row._id);
  },
});

type AgentProofArg = { id: string; token: string; expiresAt: number };

/**
 * One attempt at one claimed row: build the envelope from the event as it
 * reads now, publish it, settle the row. `agent` is the acting agent's own
 * token, given only to the first attempt (ADR 0019). Never throws for the
 * row's sake: a failure to read is a retry, a missing event is discarded.
 */
async function attempt(
  ctx: ActionCtx,
  row: ClaimedRow,
  claimId: string,
  cfg: AdmetosBusConfig,
  agent?: AgentProofArg,
): Promise<void> {
  // The trace of the request that caused the event, kept on the row so
  // retries keep it; absent, each attempt starts its own.
  const traceId = row.traceId && isTraceId(row.traceId) ? row.traceId : newTraceId();
  const settle = (v: PublishVerdict, extra: { error?: string; busEventId?: string; subject?: string } = {}) =>
    ctx.runMutation(internal.admetosBus._settle, { id: row.id, claimId, verdict: v, now: Date.now(), traceId, ...extra });

  let found;
  try {
    found = await ctx.runQuery(internal.admetosBus._event, { eventId: row.eventId, expectedOrg: row.orgId });
  } catch (err) {
    await settle("retry", { error: `could not read the event: ${err instanceof Error ? err.message : String(err)}` });
    return;
  }
  // Expiring before the bus can check it: send as `system` instead.
  const proof = agent && Date.now() < agent.expiresAt - AGENT_PROOF_SEND_MARGIN_MS ? agent : undefined;
  const envelope = found
    ? await buildEnvelope(found.event, row.orgId, found.facts, proof ? { admetosAgentId: proof.id } : undefined)
    : null;
  if (!found || !envelope) {
    await ctx.runMutation(internal.admetosBus._discard, { id: row.id, claimId });
    return;
  }
  const token = envelope.actortype === "agent" ? proof?.token : undefined;
  const deps = { fetch, now: Date.now, cache: tokens, traceId };
  let sent = envelope;
  let outcome: PublishOutcome = await publishToBus(envelope, cfg, deps, token);
  // A refusal, or a 401 (the bus could not verify what it was sent), while
  // carrying the agent's token is a refused proof.
  if (token && outcome.kind !== "published" && (outcome.kind === "dropped" || outcome.status === 401)) {
    const refused = outcome.reason;
    // The event still goes out, at once, as `system`, in the same attempt. An
    // outage while carrying it is an ordinary retry, and retries never carry
    // it.
    console.warn(
      `admetos bus: agent actor refused for ${envelope.type} ${envelope.id} trace=${traceId}: ${refused}; publishing as system`,
    );
    const asSystem = await buildEnvelope(found.event, row.orgId, found.facts);
    if (asSystem) {
      sent = asSystem;
      outcome = await publishToBus(asSystem, cfg, deps);
    }
  }
  const final: PublishOutcome = outcome;
  await settle(final.kind === "published" ? "published" : final.kind === "retry" ? "retry" : "dead", {
    ...(final.kind === "published" ? {} : { error: final.reason }),
    busEventId: sent.id,
    ...(sent.subject ? { subject: sent.subject } : {}),
  });
}

/**
 * The first attempt, scheduled by emitEvent as the mutation commits. It holds
 * the row from the start, so it alone may carry the agent's token. Arguments
 * of the old shape (`eventId`, `orgId`, `attempt`: a publish scheduled before
 * the outbox) are queued as a row and left to the drain; that branch can go
 * once no such job can still be pending.
 */
export const publish = internalAction({
  args: {
    outboxId: v.optional(v.id("admetosOutbox")),
    // The acting agent's own Admetos token (ADR 0019), only on the first
    // attempt and only while it has time left (convex/events.ts).
    agent: v.optional(v.object({ id: v.string(), token: v.string(), expiresAt: v.number() })),
    eventId: v.optional(v.id("events")),
    orgId: v.optional(v.string()),
    attempt: v.optional(v.number()),
    traceId: v.optional(v.string()),
  },
  handler: async (ctx, { outboxId, agent, eventId, orgId, traceId }) => {
    const cfg = admetosBusConfig();
    if (!cfg) return;
    if (!outboxId) {
      if (eventId && orgId) await ctx.runMutation(internal.admetosBus._requeue, { eventId, orgId, ...(traceId ? { traceId } : {}) });
      return;
    }
    const row = await ctx.runQuery(internal.admetosBus._heldByFirst, { id: outboxId });
    if (!row) return;
    await attempt(ctx, row, FIRST_ATTEMPT_CLAIM, cfg, agent);
  },
});

/** Work through what is due: retries, and rows a crashed attempt left behind. Every minute (crons.ts). */
export const drain = internalAction({
  args: {},
  handler: async (ctx) => {
    const cfg = admetosBusConfig();
    if (!cfg) return;
    const now = Date.now();
    const claimId = claimToken();
    const rows = await ctx.runMutation(internal.admetosBus._claimDue, { now, claimId, limit: DRAIN_LIMIT });
    for (const row of rows) {
      try {
        await attempt(ctx, row, claimId, cfg);
      } catch (err) {
        // The row stays leased and comes due again when the lease lapses.
        console.warn(`admetos bus: drain attempt failed for ${row.eventId}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    await ctx.runMutation(internal.admetosBus._prune, { now });
  },
});

/** A publish scheduled before the outbox: queue its event once, due now. */
export const _requeue = internalMutation({
  args: { eventId: v.id("events"), orgId: v.string(), traceId: v.optional(v.string()) },
  handler: async (ctx, { eventId, orgId, traceId }) => {
    if (await ctx.db.query("admetosOutbox").withIndex("by_event", (q) => q.eq("eventId", eventId)).first()) return;
    const event = await ctx.db.get(eventId);
    if (!event) return;
    const now = Date.now();
    await ctx.db.insert("admetosOutbox", {
      eventId,
      orgId,
      type: ADMETOS_EVENT_TYPES[event.type] ?? event.type,
      ...(traceId && isTraceId(traceId) ? { traceId } : {}),
      ...newDelivery(now),
      createdAt: now,
      updatedAt: now,
    });
  },
});

/** The newest dead letters, in the shape every Admetos product lists them (`DeadLetter`). Never the event's data. */
export const deadLetters = internalQuery({
  args: { limit: v.optional(v.number()) },
  handler: async (ctx, { limit }) => {
    const rows = await ctx.db
      .query("admetosOutbox")
      .withIndex("by_status_updated", (q) => q.eq("status", "dead"))
      .order("desc")
      .take(Math.max(1, Math.min(500, Math.floor(limit ?? 100))));
    return rows.map((r) => ({
      eventId: r.busEventId ?? r.eventId,
      type: r.type,
      ...(r.subject ? { subject: r.subject } : {}),
      orgid: r.orgId,
      attempts: Math.max(1, r.attempts),
      error: r.lastError ?? "",
      failedAt: r.deadAt ?? r.updatedAt,
      ...(r.redrivenAt !== undefined ? { redrivenAt: r.redrivenAt } : {}),
    }));
  },
});

/**
 * Put one dead letter back: due now, a fresh set of attempts, the same
 * envelope id, so the bus dedupes it if an earlier attempt did land.
 * `eventId` is the dead letter's (the bus event id, or Operate's event id
 * when no envelope was ever built).
 */
export const redrive = internalMutation({
  args: { eventId: v.string() },
  handler: async (ctx, { eventId }) => {
    const operateId = ctx.db.normalizeId("events", eventId);
    const row =
      (await ctx.db.query("admetosOutbox").withIndex("by_bus_event", (q) => q.eq("busEventId", eventId)).first()) ??
      (operateId ? await ctx.db.query("admetosOutbox").withIndex("by_event", (q) => q.eq("eventId", operateId)).first() : null);
    if (!row) return { redriven: false };
    const now = Date.now();
    const back = redriveDelivery(deliveryOf(row), now);
    if (!back) return { redriven: false };
    await ctx.db.patch(row._id, { ...back, updatedAt: now });
    await ctx.scheduler.runAfter(0, internal.admetosBus.drain, {});
    return { redriven: true };
  },
});

// Only compare a state and event already seen by the reader. Never return
// a title, another occurrence, or the replacement value on disagreement.
export const _currentTask = internalQuery({
  args: { org: v.string(), id: v.string(), event: v.string(), state: v.string() },
  handler: async (ctx, args) => {
    const taskId = ctx.db.normalizeId("tasks", args.id);
    if (!taskId) return false;
    const head = await ctx.db.query("taskPublicationHeads")
      .withIndex("by_task", q => q.eq("taskId", taskId)).unique();
    if (!head || head.org !== args.org) return false;
    const e = await ctx.db.get(head.eventId);
    if (!e?.spaceId || e.taskState !== args.state || e.taskVersion !== head.version) return false;
    // Node history is bounded. A live card can also be matched by its exact
    // owner-assigned monotonic time when its event has rotated out of history.
    if (args.event !== await busEventId(e.createdAt, e._id) &&
        (args.state === "deleted" || args.event !== `version:${head.version}`)) return false;
    const space = await ctx.db.get(e.spaceId);
    if (!space || space.private || space.parentType !== "workspace" || space.parentId !== e.scopeId) return false;
    const workspace = ctx.db.normalizeId("workspaces", space.parentId);
    if (!workspace || (await ctx.db.get(workspace))?.admetosOrgId !== args.org) return false;
    const task = await ctx.db.get(taskId);
    if (args.state === "deleted") return task === null && e.type === "task.deleted";
    if (!task || task.listId !== e.listId) return false;
    const list = await ctx.db.get(task.listId);
    if (!list || (await getSpaceForList(ctx, list))?._id !== e.spaceId) return false;
    const status = await ctx.db.get(task.statusId);
    return !!status && status.listId === task.listId && workState(status.category) === args.state;
  },
});
