import { v } from "convex/values";
import { internalAction, internalMutation, internalQuery } from "./_generated/server";
import { internal } from "./_generated/api";
import {
  BusTokenCache,
  admetosFetch,
  machineToken,
  newTraceId,
} from "./_admetosBus";
import {
  CONSUMED_EVENT_TYPES,
  admetosConsumerConfig,
  sealSecret,
  secretAad,
  type AdmetosConsumerConfig,
} from "./_admetosInbound";

// Registering Operate's webhook subscriptions with the Admetos event bus.
//
// The bus delivers only to subscriptions created through its API
// (`POST /v1/subscriptions`, scope `events:subscribe`), per org and app; a
// manifest's `events.subscribes` is a declaration, never acted on. So for
// each org that installed Operate, Operate creates one subscription per
// consumed type, with a machine token for that org's installation, and
// keeps the signing secret the bus returns once (sealed).
//
// `ensure` is idempotent: it keeps a subscription whose secret it holds,
// replaces one it cannot verify (secret lost, or endpoint changed), and
// creates what is missing. It is scheduled when a workspace first mirrors
// an Admetos org (convex/_admetos.ts). To run it by hand, for one org or
// for every mirrored org:
//
//   npx convex run admetosSubscriptions:ensure '{"orgId":"org_…"}'
//   npx convex run admetosSubscriptions:ensureAll
//
// The org must have installed Operate after `events:subscribe` was in the
// manifest; otherwise the token endpoint answers invalid_grant and nothing
// is created.

const tokens = new BusTokenCache();

/** Where the bus delivers: ADMETOS_EVENTS_WEBHOOK_URL, else this deployment. */
export function webhookEndpoint(
  env: Record<string, string | undefined> = process.env,
): string | null {
  const explicit = env.ADMETOS_EVENTS_WEBHOOK_URL?.trim();
  if (explicit) return explicit;
  const site = env.CONVEX_SITE_URL?.trim().replace(/\/+$/, "");
  return site ? `${site}/admetos/events` : null;
}

export const _held = internalQuery({
  args: { orgId: v.string() },
  handler: async (ctx, { orgId }) =>
    await ctx.db
      .query("admetosSubscriptions")
      .withIndex("by_org", (q) => q.eq("orgId", orgId))
      .collect(),
});

export const _store = internalMutation({
  args: {
    orgId: v.string(),
    subscriptionId: v.string(),
    filter: v.string(),
    endpoint: v.string(),
    sealedSecret: v.string(),
  },
  handler: async (ctx, args) => {
    await ctx.db.insert("admetosSubscriptions", { ...args, createdAt: Date.now() });
  },
});

export const _forget = internalMutation({
  args: { orgId: v.string(), subscriptionId: v.string() },
  handler: async (ctx, { orgId, subscriptionId }) => {
    const rows = await ctx.db
      .query("admetosSubscriptions")
      .withIndex("by_org", (q) => q.eq("orgId", orgId))
      .collect();
    for (const r of rows) {
      if (r.subscriptionId === subscriptionId) await ctx.db.delete(r._id);
    }
  },
});

export const _mirroredOrgs = internalQuery({
  args: {},
  handler: async (ctx) => {
    const rows = await ctx.db
      .query("workspaces")
      .withIndex("by_admetos_org", (q) => q.gt("admetosOrgId", ""))
      .collect();
    return [...new Set(rows.map((w) => w.admetosOrgId!).filter(Boolean))];
  },
});

type Remote = { id: string; filter: string; endpoint: string };

async function call(
  cfg: AdmetosConsumerConfig,
  token: string,
  method: "GET" | "POST" | "DELETE",
  path: string,
  traceId: string,
  body?: unknown,
): Promise<Response> {
  return await admetosFetch(
    fetch,
    `${cfg.eventsUrl}${path}`,
    {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/json",
        ...(body ? { "content-type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    },
    traceId,
  );
}

export type EnsureResult =
  | { ok: false; reason: string }
  | { ok: true; kept: string[]; created: string[]; removed: string[] };

export const ensure = internalAction({
  args: { orgId: v.string() },
  handler: async (ctx, { orgId }): Promise<EnsureResult> => {
    const cfg = admetosConsumerConfig();
    if (!cfg) return { ok: false, reason: "not configured" };
    const endpoint = webhookEndpoint();
    if (!endpoint) return { ok: false, reason: "no webhook endpoint" };

    // One trace for the whole reconciliation: token, list, deletes, creates.
    const traceId = newTraceId();
    const tok = await machineToken(
      cfg,
      orgId,
      { fetch, now: Date.now, cache: tokens, traceId },
      "events:subscribe",
    );
    if (!tok.ok) {
      const outcome = tok.outcome;
      return {
        ok: false,
        reason: outcome.kind === "published" ? "no token" : outcome.reason,
      };
    }

    const listed = await call(cfg, tok.token, "GET", "/v1/subscriptions", traceId);
    if (!listed.ok) return { ok: false, reason: `list: HTTP ${listed.status}` };
    const remote = (
      ((await listed.json()) as { subscriptions?: Remote[] }).subscriptions ?? []
    ).filter((s) => (CONSUMED_EVENT_TYPES as readonly string[]).includes(s.filter));
    const held = await ctx.runQuery(internal.admetosSubscriptions._held, { orgId });

    const kept: string[] = [];
    const created: string[] = [];
    const removed: string[] = [];

    for (const filter of CONSUMED_EVENT_TYPES) {
      let have = false;
      for (const sub of remote.filter((s) => s.filter === filter)) {
        const mine = held.some((h) => h.subscriptionId === sub.id);
        if (!have && mine && sub.endpoint === endpoint) {
          have = true;
          kept.push(sub.id);
          continue;
        }
        // A subscription whose secret Operate does not hold delivers events
        // it can only refuse; a duplicate delivers everything twice.
        const del = await call(cfg, tok.token, "DELETE", `/v1/subscriptions/${encodeURIComponent(sub.id)}`, traceId);
        if (del.ok || del.status === 404) {
          removed.push(sub.id);
          await ctx.runMutation(internal.admetosSubscriptions._forget, {
            orgId,
            subscriptionId: sub.id,
          });
        }
      }
      if (have) continue;

      const res = await call(cfg, tok.token, "POST", "/v1/subscriptions", traceId, {
        filter,
        endpoint,
      });
      if (!res.ok) {
        return { ok: false, reason: `create ${filter}: HTTP ${res.status}` };
      }
      const made = (await res.json()) as { id?: string; secret?: string };
      if (!made.id || !made.secret) {
        return { ok: false, reason: `create ${filter}: no id or secret` };
      }
      await ctx.runMutation(internal.admetosSubscriptions._store, {
        orgId,
        subscriptionId: made.id,
        filter,
        endpoint,
        sealedSecret: await sealSecret(
          cfg.secretKey,
          made.secret,
          secretAad(orgId, made.id),
        ),
      });
      created.push(made.id);
    }

    // Rows for subscriptions the bus no longer lists are dead weight.
    const live = new Set([...kept, ...created]);
    for (const h of held) {
      if (!live.has(h.subscriptionId) && !removed.includes(h.subscriptionId)) {
        await ctx.runMutation(internal.admetosSubscriptions._forget, {
          orgId,
          subscriptionId: h.subscriptionId,
        });
        removed.push(h.subscriptionId);
      }
    }
    return { ok: true, kept, created, removed };
  },
});

export const ensureAll = internalAction({
  args: {},
  handler: async (ctx): Promise<Record<string, EnsureResult>> => {
    const out: Record<string, EnsureResult> = {};
    if (!admetosConsumerConfig()) return out;
    const orgs = await ctx.runQuery(internal.admetosSubscriptions._mirroredOrgs, {});
    for (const orgId of orgs) {
      out[orgId] = await ctx.runAction(internal.admetosSubscriptions.ensure, { orgId });
    }
    return out;
  },
});
