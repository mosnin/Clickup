import { admetosBusConfig, type AdmetosBusConfig } from "./_admetosBus";

// Consuming the Admetos event bus. Pure: WebCrypto and injected values only,
// so every rule here runs offline in a test. convex/admetosInbound.ts is the
// HTTP route and the mutation that applies an event; convex/
// admetosSubscriptions.ts registers the subscriptions that deliver them.
//
// Operate consumes two Govern events, so that an agent Govern suspends or
// deletes stops working here at once instead of when its five-minute agent
// token runs out.
//
// Inert unless the bus is configured (ADMETOS_EVENTS_URL, ADMETOS_ISSUER,
// ADMETOS_CLIENT_ID, ADMETOS_CLIENT_SECRET) AND ADMETOS_WEBHOOK_SECRET_KEY
// holds a 32-byte base64 key, which seals the per-subscription signing
// secrets at rest. Without both, the route answers 404 and no subscription
// is created.

/** The bus's delivery header (WEBHOOK_SIGNATURE_HEADER in @admetos/contracts). */
export const WEBHOOK_SIGNATURE_HEADER = "admetos-signature";
/** Signatures older (or newer) than this are refused, as the spec says. */
export const SIGNATURE_TOLERANCE_SECONDS = 300;
/** Envelope data is at most 64 KiB; leave room for the attributes. */
export const MAX_BODY_BYTES = 128 * 1024;

export const GOVERN_AGENT_STATUS_CHANGED = "com.admetos.govern.agent.status_changed";
export const GOVERN_AGENT_DELETED = "com.admetos.govern.agent.deleted";

/** What Operate subscribes to, one subscription per type. */
export const CONSUMED_EVENT_TYPES = [
  GOVERN_AGENT_STATUS_CHANGED,
  GOVERN_AGENT_DELETED,
] as const;

/** Govern's agent id, the same id Admetos agent tokens carry as `agent.id`. */
export const GOVERN_AGENT_ID = /^agt_[A-Za-z0-9_]{8,64}$/;

export type AdmetosConsumerConfig = AdmetosBusConfig & {
  secretKey: Uint8Array;
};

type Env = Record<string, string | undefined>;

function decodeBase64(raw: string): Uint8Array | null {
  try {
    const bin = atob(raw.trim());
    return Uint8Array.from(bin, (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}

/** Null (inert) unless the bus is configured and the sealing key is usable. */
export function admetosConsumerConfig(
  env: Env = process.env,
): AdmetosConsumerConfig | null {
  const bus = admetosBusConfig(env);
  const raw = env.ADMETOS_WEBHOOK_SECRET_KEY;
  if (!bus || !raw) return null;
  const secretKey = decodeBase64(raw);
  if (!secretKey || secretKey.length !== 32) return null;
  return { ...bus, secretKey };
}

// ── Signing secrets at rest ─────────────────────────────────────────────

const SEALED_PREFIX = "v1:";
const utf8 = (s: string) => new TextEncoder().encode(s);

async function aesKey(raw: Uint8Array): Promise<CryptoKey> {
  return await crypto.subtle.importKey("raw", new Uint8Array(raw), "AES-GCM", false, [
    "encrypt",
    "decrypt",
  ]);
}

/** Additional data: a sealed secret cannot be moved to another org's row. */
export function secretAad(orgId: string, subscriptionId: string): string {
  return `${orgId}/${subscriptionId}`;
}

/** `v1:` + base64(12-byte IV ‖ AES-256-GCM ciphertext), the bus's own layout. */
export async function sealSecret(
  key: Uint8Array,
  plaintext: string,
  aad: string,
): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: utf8(aad) },
      await aesKey(key),
      utf8(plaintext),
    ),
  );
  const out = new Uint8Array(iv.length + ct.length);
  out.set(iv);
  out.set(ct, iv.length);
  return SEALED_PREFIX + btoa(String.fromCharCode(...out));
}

/** Null when the value is not ours (wrong key, wrong row, tampered). */
export async function openSecret(
  key: Uint8Array,
  sealed: string,
  aad: string,
): Promise<string | null> {
  if (!sealed.startsWith(SEALED_PREFIX)) return null;
  const raw = decodeBase64(sealed.slice(SEALED_PREFIX.length));
  if (!raw || raw.length < 13) return null;
  try {
    const pt = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: raw.slice(0, 12), additionalData: utf8(aad) },
      await aesKey(key),
      raw.slice(12),
    );
    return new TextDecoder().decode(pt);
  } catch {
    return null;
  }
}

// ── Signatures ──────────────────────────────────────────────────────────

async function hmacHex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    utf8(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, utf8(message)));
  return [...sig].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** `t=<unix>,v1=<hex HMAC-SHA256(secret, t + "." + body)>`, as the bus signs. */
export async function signWebhook(
  secret: string,
  rawBody: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<string> {
  return `t=${nowSeconds},v1=${await hmacHex(secret, `${nowSeconds}.${rawBody}`)}`;
}

export type SignatureCheck = "ok" | "missing" | "malformed" | "stale" | "bad";

/**
 * The SDK's verifyWebhook, against every secret the org's subscriptions
 * hold (one per consumed type). Freshness is checked before any secret is
 * tried, so a stale delivery is refused as stale whatever its signature.
 */
export async function checkSignature(
  secrets: readonly string[],
  rawBody: string,
  header: string | null | undefined,
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<SignatureCheck> {
  if (!header) return "missing";
  const parts = new Map<string, string>();
  for (const kv of header.split(",")) {
    const i = kv.indexOf("=");
    if (i > 0) parts.set(kv.slice(0, i).trim(), kv.slice(i + 1).trim());
  }
  const t = Number(parts.get("t"));
  const v1 = parts.get("v1");
  if (!Number.isInteger(t) || !v1 || !/^[0-9a-f]{64}$/.test(v1)) {
    return "malformed";
  }
  if (Math.abs(nowSeconds - t) > SIGNATURE_TOLERANCE_SECONDS) return "stale";
  for (const secret of secrets) {
    if (timingSafeEqual(await hmacHex(secret, `${t}.${rawBody}`), v1)) {
      return "ok";
    }
  }
  return "bad";
}

// ── Envelope ────────────────────────────────────────────────────────────

/** The attributes Operate reads. Unsigned input until checkSignature says ok. */
export type InboundEnvelope = {
  id: string;
  type: string;
  orgid: string;
  subject?: string;
  data: Record<string, unknown>;
};

export function parseEnvelope(rawBody: string): InboundEnvelope | null {
  let json: unknown;
  try {
    json = JSON.parse(rawBody);
  } catch {
    return null;
  }
  if (!json || typeof json !== "object" || Array.isArray(json)) return null;
  const e = json as Record<string, unknown>;
  const str = (v: unknown) =>
    typeof v === "string" && v.length > 0 && v.length <= 256 ? v : null;
  const id = str(e.id);
  const type = str(e.type);
  const orgid = str(e.orgid);
  if (e.specversion !== "1.0" || !id || !type || !orgid) return null;
  const data =
    e.data && typeof e.data === "object" && !Array.isArray(e.data)
      ? (e.data as Record<string, unknown>)
      : {};
  return { id, type, orgid, subject: str(e.subject) ?? undefined, data };
}

/** What one consumed event asks Operate to do. Null: acknowledge, do nothing. */
export type AgentAction = {
  kind: "status_changed" | "deleted";
  admetosAgentId: string;
  /** Govern's new status, for status_changed. */
  status?: string;
};

/**
 * Govern names the agent by its `agt_…` id in `data.agentId` (and
 * `subject`). Changes Govern reads from its registry sidecar name the agent
 * by DID instead; Operate never sees DIDs, so those are acknowledged and
 * ignored.
 */
export function agentAction(e: InboundEnvelope): AgentAction | null {
  if (e.type !== GOVERN_AGENT_STATUS_CHANGED && e.type !== GOVERN_AGENT_DELETED) {
    return null;
  }
  const id =
    typeof e.data.agentId === "string" ? e.data.agentId : (e.subject ?? "");
  if (!GOVERN_AGENT_ID.test(id)) return null;
  if (e.type === GOVERN_AGENT_DELETED) {
    return { kind: "deleted", admetosAgentId: id };
  }
  const status = typeof e.data.status === "string" ? e.data.status : null;
  if (!status) return null;
  return { kind: "status_changed", admetosAgentId: id, status };
}

/**
 * Whether a Govern status means the agent may not work. Anything but
 * `active`: Govern only vouches for active agents (paused, needs_review,
 * revoked, and the registry's suspended and retired all stop its tokens),
 * so Operate stops too.
 */
export function governStatusStopsAgent(status: string): boolean {
  return status !== "active";
}
