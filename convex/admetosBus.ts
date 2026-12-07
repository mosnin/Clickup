import { v } from "convex/values";
import { internalAction, internalQuery } from "./_generated/server";
import type { QueryCtx } from "./_generated/server";
import type { Doc, Id } from "./_generated/dataModel";
import { internal } from "./_generated/api";
import {
  BUS_RETRY_DELAYS_MS,
  type BusFacts,
  BusTokenCache,
  admetosBusConfig,
  buildEnvelope,
  newTraceId,
  publishToBus,
} from "./_admetosBus";

// Publishes one Operate event to the Admetos event bus. Scheduled from
// emitEvent() (convex/events.ts) only when the bus is configured and the
// workspace mirrors an Admetos org, so the mutation that caused the event
// never waits on, or fails because of, the bus. Transient failures retry
// with backoff a bounded number of times; refusals are logged and dropped.

const tokens = new BusTokenCache();

/**
 * What the card and links need beyond the event row, read when the event is
 * published. The record may be gone by then; the envelope still goes out
 * with what is left (see BusFacts).
 */
async function factsFor(ctx: QueryCtx, event: Doc<"events">): Promise<BusFacts> {
  if (event.type === "task.created" || event.type === "task.completed") {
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
  },
  handler: async (ctx, { eventId, orgId, attempt }) => {
    const cfg = admetosBusConfig();
    if (!cfg) return;
    const found = await ctx.runQuery(internal.admetosBus._event, { eventId });
    if (!found) return;
    const envelope = await buildEnvelope(found.event, orgId, found.facts);
    if (!envelope) return;

    const traceId = newTraceId();
    const outcome = await publishToBus(envelope, cfg, {
      fetch,
      now: Date.now,
      cache: tokens,
      traceId,
    });
    if (outcome.kind === "published") return;
    if (outcome.kind === "retry" && attempt < BUS_RETRY_DELAYS_MS.length) {
      await ctx.scheduler.runAfter(
        BUS_RETRY_DELAYS_MS[attempt],
        internal.admetosBus.publish,
        { eventId, orgId, attempt: attempt + 1 },
      );
      return;
    }
    console.warn(
      `admetos bus: dropped ${envelope.type} ${envelope.id} for ${orgId} trace=${traceId}: ${outcome.reason}`,
    );
  },
});
