import { v } from "convex/values";
import { internalAction, internalQuery } from "./_generated/server";
import { internal } from "./_generated/api";
import {
  BUS_RETRY_DELAYS_MS,
  BusTokenCache,
  admetosBusConfig,
  buildEnvelope,
  publishToBus,
} from "./_admetosBus";

// Publishes one Operate event to the Admetos event bus. Scheduled from
// emitEvent() (convex/events.ts) only when the bus is configured and the
// workspace mirrors an Admetos org, so the mutation that caused the event
// never waits on, or fails because of, the bus. Transient failures retry
// with backoff a bounded number of times; refusals are logged and dropped.

const tokens = new BusTokenCache();

export const _event = internalQuery({
  args: { eventId: v.id("events") },
  handler: async (ctx, { eventId }) => ctx.db.get(eventId),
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
    const event = await ctx.runQuery(internal.admetosBus._event, { eventId });
    if (!event) return;
    const envelope = await buildEnvelope(event, orgId);
    if (!envelope) return;

    const outcome = await publishToBus(envelope, cfg, {
      fetch,
      now: Date.now,
      cache: tokens,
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
      `admetos bus: dropped ${envelope.type} ${envelope.id} for ${orgId}: ${outcome.reason}`,
    );
  },
});
