import type { Doc } from "./_generated/dataModel";

// Publishing to the Admetos event bus. Pure: no Convex context, every network
// call goes through an injected fetch, so the whole path runs offline in a
// test. convex/admetosBus.ts is the action that drives it; convex/events.ts
// decides whether to schedule it at all.
//
// Inert unless ADMETOS_EVENTS_URL, ADMETOS_ISSUER, ADMETOS_CLIENT_ID and
// ADMETOS_CLIENT_SECRET are all set on the Convex deployment, and then only
// for workspaces that mirror an Admetos org (`workspaces.admetosOrgId`).
//
// The token is a machine token (client credentials, one per org
// installation), so the bus only accepts `actortype: system` with
// `actorid` = our app id. The Operate person or agent who caused the event
// therefore travels in `data.actor`, as ids only.

/** Manifest id (public/.well-known/admetos-app.json). Namespace and actor. */
export const ADMETOS_APP_ID = "operate";
/** `EVENTS_AUDIENCE` in @admetos/contracts. */
export const EVENTS_AUDIENCE = "urn:admetos:events";

/**
 * The deliberate, small set Operate publishes, keyed by Operate's own event
 * type. Anything not here never leaves the deployment.
 */
export const ADMETOS_EVENT_TYPES: Readonly<Record<string, string>> = {
  "task.created": `com.admetos.${ADMETOS_APP_ID}.task.created`,
  "task.completed": `com.admetos.${ADMETOS_APP_ID}.task.completed`,
  "comment.created": `com.admetos.${ADMETOS_APP_ID}.comment.created`,
};

export type AdmetosBusConfig = {
  eventsUrl: string;
  issuer: string;
  clientId: string;
  clientSecret: string;
};

type Env = Record<string, string | undefined>;

function trimSlash(s: string): string {
  return s.replace(/\/+$/, "");
}

function acceptableUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    if (u.protocol === "https:") return true;
    // Local development against a bus on this machine.
    return (
      u.protocol === "http:" &&
      (u.hostname === "localhost" || u.hostname === "127.0.0.1")
    );
  } catch {
    return false;
  }
}

/** Null (inert) unless every variable is set and the URLs are usable. */
export function admetosBusConfig(
  env: Env = process.env,
): AdmetosBusConfig | null {
  const eventsUrl = env.ADMETOS_EVENTS_URL?.trim();
  const issuer = env.ADMETOS_ISSUER?.trim();
  const clientId = env.ADMETOS_CLIENT_ID?.trim();
  const clientSecret = env.ADMETOS_CLIENT_SECRET;
  if (!eventsUrl || !issuer || !clientId || !clientSecret) return null;
  if (!acceptableUrl(eventsUrl) || !acceptableUrl(issuer)) return null;
  return {
    eventsUrl: trimSlash(eventsUrl),
    issuer: trimSlash(issuer),
    clientId,
    clientSecret,
  };
}

// ── Envelope ─────────────────────────────────────────────────────────────

/** CloudEvents 1.0 + the Admetos extensions, field for field. */
export type AdmetosEnvelope = {
  specversion: "1.0";
  id: string;
  source: string;
  type: string;
  time: string;
  subject?: string;
  datacontenttype: "application/json";
  data?: Record<string, unknown>;
  orgid: string;
  actortype: "user" | "agent" | "system";
  actorid: string;
};

const B32 = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/**
 * A ULID-layout id (the SDK's `eventId()` layout: 10 time characters, 16
 * more) that is DETERMINISTIC in the Operate event: the time part is the
 * event's own timestamp and the rest is drawn from a hash of its row id. The
 * bus is idempotent on id, so a retry, or a second run of the same scheduled
 * action, can never publish the event twice.
 */
export async function busEventId(
  createdAt: number,
  operateEventId: string,
): Promise<string> {
  let ts = "";
  let t = Math.max(0, Math.floor(createdAt));
  for (let i = 0; i < 10; i++) {
    ts = B32[t % 32] + ts;
    t = Math.floor(t / 32);
  }
  const digest = new Uint8Array(
    await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(`operate-event:${operateEventId}`),
    ),
  );
  let r = "";
  for (let i = 0; i < 16; i++) r += B32[digest[i]! % 32];
  return ts + r;
}

export type BusEventRow = Pick<
  Doc<"events">,
  | "_id"
  | "type"
  | "scopeType"
  | "scopeId"
  | "actorType"
  | "actorId"
  | "entityId"
  | "entityTitle"
  | "listId"
  | "payload"
  | "createdAt"
>;

function str(v: unknown): string | undefined {
  return typeof v === "string" && v ? v : undefined;
}

/**
 * What goes out, and nothing more: ids, plus a task's title. Never comment
 * bodies or snippets, names, emails, descriptions or custom field values.
 * The Operate actor (person or agent) is an id and a kind; consumers that
 * want more ask Operate, which checks access.
 */
export function busData(row: BusEventRow): Record<string, unknown> | null {
  const actor = { type: row.actorType, id: row.actorId };
  const base = {
    workspaceId: row.scopeId,
    ...(row.listId ? { listId: row.listId } : {}),
    actor,
  };
  switch (row.type) {
    case "task.created":
    case "task.completed":
      return {
        taskId: row.entityId,
        ...(row.entityTitle ? { title: row.entityTitle.slice(0, 500) } : {}),
        ...base,
      };
    case "comment.created": {
      const p =
        row.payload && typeof row.payload === "object"
          ? (row.payload as Record<string, unknown>)
          : {};
      const parentType = str(p.parentType);
      const parentId = str(p.parentId);
      return {
        commentId: row.entityId,
        ...(parentType ? { parentType } : {}),
        ...(parentId ? { parentId } : {}),
        ...base,
      };
    }
    default:
      return null;
  }
}

/** Null when the event is not one Operate publishes. */
export async function buildEnvelope(
  row: BusEventRow,
  orgId: string,
): Promise<AdmetosEnvelope | null> {
  const type = ADMETOS_EVENT_TYPES[row.type];
  if (!type || row.scopeType !== "workspace") return null;
  const data = busData(row);
  if (!data) return null;
  return {
    specversion: "1.0",
    id: await busEventId(row.createdAt, row._id),
    source: `adm://${ADMETOS_APP_ID}`,
    type,
    time: new Date(row.createdAt).toISOString(),
    subject: row.entityId,
    datacontenttype: "application/json",
    data,
    orgid: orgId,
    actortype: "system",
    actorid: ADMETOS_APP_ID,
  };
}

// ── Machine token + publish ──────────────────────────────────────────────

export type PublishOutcome =
  | { kind: "published" }
  /** Permanent: log it and stop. Never retried. */
  | { kind: "dropped"; reason: string }
  /** Transient: worth another attempt later. */
  | { kind: "retry"; reason: string };

type CachedToken = { token: string; expiresAt: number };

/** Refresh this long before a token expires, so one never dies mid-request. */
export const TOKEN_REFRESH_MARGIN_MS = 30_000;
/** How long an installation refusal is remembered before asking again. */
export const REFUSAL_TTL_MS = 5 * 60_000;
const TIMEOUT_MS = 10_000;

/**
 * Per-org machine tokens, kept until 30s before expiry, plus recent
 * installation refusals so a burst of events from an uninstalled org costs
 * the token endpoint one request, not one per event. In-memory: it lives as
 * long as the isolate does, which is all a cache needs to promise.
 */
export class BusTokenCache {
  private tokens = new Map<string, CachedToken>();
  private refused = new Map<string, number>();

  get(key: string, now: number): string | null {
    const hit = this.tokens.get(key);
    if (!hit) return null;
    if (now >= hit.expiresAt - TOKEN_REFRESH_MARGIN_MS) {
      this.tokens.delete(key);
      return null;
    }
    return hit.token;
  }
  set(key: string, token: string, expiresAt: number): void {
    this.tokens.set(key, { token, expiresAt });
  }
  evict(key: string): void {
    this.tokens.delete(key);
  }
  refuse(key: string, now: number): void {
    this.refused.set(key, now + REFUSAL_TTL_MS);
  }
  isRefused(key: string, now: number): boolean {
    const until = this.refused.get(key);
    if (until === undefined) return false;
    if (now >= until) {
      this.refused.delete(key);
      return false;
    }
    return true;
  }
}

export type PublishDeps = {
  fetch: typeof fetch;
  now: () => number;
  cache: BusTokenCache;
};

async function timedFetch(
  doFetch: typeof fetch,
  url: string,
  init: RequestInit,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    return await doFetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/** RFC 6749 2.3.1: form-encode each part before Basic encoding. */
function basicAuth(clientId: string, clientSecret: string): string {
  const enc = (v: string) => encodeURIComponent(v).replace(/%20/g, "+");
  return `Basic ${btoa(`${enc(clientId)}:${enc(clientSecret)}`)}`;
}

function transient(status: number): boolean {
  return status === 429 || status >= 500;
}

export type TokenResult =
  | { ok: true; token: string }
  | { ok: false; outcome: PublishOutcome };

/** Cache key for one org's bus token with one scope. */
export function busTokenKey(
  cfg: AdmetosBusConfig,
  orgId: string,
  scope: string,
): string {
  return `${cfg.issuer}|${cfg.clientId}|${orgId}|${scope}`;
}

/**
 * A machine token for the bus in one org, with one scope: `events:publish`
 * to publish, `events:subscribe` to manage webhook subscriptions.
 */
export async function machineToken(
  cfg: AdmetosBusConfig,
  orgId: string,
  deps: PublishDeps,
  scope: "events:publish" | "events:subscribe" = "events:publish",
): Promise<TokenResult> {
  const key = busTokenKey(cfg, orgId, scope);
  const now = deps.now();
  if (deps.cache.isRefused(key, now)) {
    return {
      ok: false,
      outcome: { kind: "dropped", reason: "installation refused (cached)" },
    };
  }
  const cached = deps.cache.get(key, now);
  if (cached) return { ok: true, token: cached };

  const body = new URLSearchParams({
    grant_type: "client_credentials",
    org: orgId,
    resource: EVENTS_AUDIENCE,
    scope,
  });
  let res: Response;
  try {
    res = await timedFetch(deps.fetch, `${cfg.issuer}/oauth2/token`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
        authorization: basicAuth(cfg.clientId, cfg.clientSecret),
      },
      body: body.toString(),
    });
  } catch (err) {
    return {
      ok: false,
      outcome: {
        kind: "retry",
        reason: `token endpoint unreachable: ${err instanceof Error ? err.message : String(err)}`,
      },
    };
  }
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (res.ok && typeof json.access_token === "string" && json.access_token) {
    const ttl =
      typeof json.expires_in === "number" && json.expires_in > 0
        ? json.expires_in * 1000
        : 5 * 60_000;
    deps.cache.set(key, json.access_token, deps.now() + ttl);
    return { ok: true, token: json.access_token };
  }
  if (transient(res.status)) {
    return {
      ok: false,
      outcome: { kind: "retry", reason: `token endpoint HTTP ${res.status}` },
    };
  }
  // invalid_grant (no installation), invalid_client, invalid_scope,
  // invalid_target, unauthorized_client: an answer, not an outage. Remember
  // it briefly and drop the event; asking again now would get the same no.
  deps.cache.refuse(key, deps.now());
  const code = typeof json.error === "string" ? json.error : `http_${res.status}`;
  return {
    ok: false,
    outcome: { kind: "dropped", reason: `installation refused: ${code}` },
  };
}

/** One attempt. The caller owns retry scheduling. */
export async function publishToBus(
  envelope: AdmetosEnvelope,
  cfg: AdmetosBusConfig,
  deps: PublishDeps,
): Promise<PublishOutcome> {
  const tok = await machineToken(cfg, envelope.orgid, deps);
  if (!tok.ok) return tok.outcome;

  let res: Response;
  try {
    res = await timedFetch(deps.fetch, `${cfg.eventsUrl}/v1/events`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${tok.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ events: [envelope] }),
    });
  } catch (err) {
    return {
      kind: "retry",
      reason: `bus unreachable: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (res.ok) return { kind: "published" };
  if (res.status === 401) {
    // Expired or revoked under us: mint a fresh one next attempt.
    deps.cache.evict(busTokenKey(cfg, envelope.orgid, "events:publish"));
    return { kind: "retry", reason: "bus HTTP 401" };
  }
  if (transient(res.status)) {
    return { kind: "retry", reason: `bus HTTP ${res.status}` };
  }
  const detail = (await res.text().catch(() => "")).slice(0, 300);
  return { kind: "dropped", reason: `bus HTTP ${res.status} ${detail}`.trim() };
}

/** Backoff between attempts; one entry per retry. */
export const BUS_RETRY_DELAYS_MS = [30_000, 2 * 60_000, 10 * 60_000];
