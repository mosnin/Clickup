import { admetosBusConfig, type AdmetosBusConfig } from "./_admetosBus";
import { clip, parseUrn, readLinks, type Link } from "./_admetosObjects";
import type { CallApprovalStatus } from "../src/lib/call-approval";

// Consuming the Admetos event bus. Pure: WebCrypto and injected values only,
// so every rule here runs offline in a test. convex/admetosInbound.ts is the
// HTTP route and the mutation that applies an event; convex/
// admetosSubscriptions.ts registers the subscriptions that deliver them.
//
// Operate consumes Govern's agent events, so that an agent Govern suspends or
// deletes stops working here at once instead of when its five-minute agent
// token runs out; Podium's action items, so that what a call decided
// someone should do lands in Operate as a task; Govern's held tool calls,
// so that people are asked to approve one and stop being asked once Govern
// has decided it; and Accounts' lifecycle
// events, so that a person removed from the org (or the org, or Operate's
// installation in it) loses access here too.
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

export const PODIUM_ACTION_ITEM_CREATED = "com.admetos.podium.action_item.created";

/** Admetos ADR 0026: the MCP gateway held a tool call until people approve it. */
export const GOVERN_CALL_APPROVAL_REQUESTED = "com.admetos.govern.call_approval.requested";
/** Govern settled it: approved, denied, or the hold lapsed. */
export const GOVERN_CALL_APPROVAL_DECIDED = "com.admetos.govern.call_approval.decided";
/** The gateway ran an approved call, or would not: executed, failed, refused. */
export const GOVERN_CALL_APPROVAL_EXECUTED = "com.admetos.govern.call_approval.executed";
/** Admetos ADR 0044 decision 3d: the approving team could no longer reach its quorum; the org's admins approve it now. */
export const GOVERN_CALL_APPROVAL_ESCALATED = "com.admetos.govern.call_approval.escalated";

/** ACCOUNTS_EVENT_TYPES in @admetos/contracts: a footing in a workspace changed or ended. */
export const ACCOUNTS_MEMBER_REMOVED = "com.admetos.accounts.member.removed";
export const ACCOUNTS_MEMBER_ROLE_CHANGED = "com.admetos.accounts.member.role_changed";
/**
 * Admetos ADR 0042: a person's teams in a workspace changed. Carries their
 * whole footing (role and teams) at a membershipVersion, so it is ordered and
 * applied like a role change.
 */
export const ACCOUNTS_MEMBER_TEAMS_CHANGED = "com.admetos.accounts.member.teams_changed";
/** A team was made or renamed: its name, the one name Accounts publishes. */
export const ACCOUNTS_TEAM_UPDATED = "com.admetos.accounts.team.updated";
/** A team was deleted, after each member's new footing. */
export const ACCOUNTS_TEAM_DELETED = "com.admetos.accounts.team.deleted";
export const ACCOUNTS_ORGANIZATION_DELETED = "com.admetos.accounts.organization.deleted";
export const ACCOUNTS_INSTALLATION_REMOVED = "com.admetos.accounts.installation.removed";
export const ACCOUNTS_AGENT_REVOKED = "com.admetos.accounts.agent.revoked";
/** ADR 0020: the person deleted their Admetos account. Sent per workspace, after member.removed. */
export const ACCOUNTS_PERSON_ERASED = "com.admetos.accounts.person.erased";
/**
 * ADR 0028: an operator retired an Accounts signing key at once because it
 * may be stolen. Sent in every workspace, with `data.kid` and no `data.org`.
 */
export const ACCOUNTS_SIGNING_KEY_RETIRED = "com.admetos.accounts.signing_key.retired";

/** What an erased person is called wherever their work stays behind. */
export const FORMER_MEMBER = "Former member";

/** Operate's app id in Admetos (ADMETOS_APP_ID in _admetosBus.ts). */
const OPERATE_APP_ID = "operate";

/**
 * Where retired signing key ids are kept (a `platformSettings` row, value: the
 * kids, newest last). One list for the deployment: a key is the issuer's, not
 * a workspace's. Every Admetos token the Next side verifies is checked
 * against it (src/lib/admetos/oidc.ts).
 */
export const RETIRED_SIGNING_KEYS_SETTING = "admetos.retiredSigningKeys";
/** Retirements are rare; past this many the oldest is dropped. */
export const RETIRED_SIGNING_KEYS_MAX = 64;
const KID = /^[A-Za-z0-9_.:-]{1,128}$/;

/** The kid a `signing_key.retired` event retires, or null for anything else. */
export function retiredSigningKey(e: InboundEnvelope): string | null {
  if (e.type !== ACCOUNTS_SIGNING_KEY_RETIRED) return null;
  return typeof e.data.kid === "string" && KID.test(e.data.kid) ? e.data.kid : null;
}

/** The retired list after adding `kid`: once, newest last, capped. */
export function withRetiredKey(list: unknown, kid: string): string[] {
  const kids = Array.isArray(list)
    ? list.filter((k): k is string => typeof k === "string" && k !== kid)
    : [];
  kids.push(kid);
  return kids.slice(-RETIRED_SIGNING_KEYS_MAX);
}

/** What Operate subscribes to, one subscription per type. */
/**
 * Holds the Admetos agent registry puts on an Operate agent (ADR 0055).
 * Published by the bus itself (only the events service may publish
 * `com.admetos.events.*`), subject the held record's URN, with a seq that
 * says which change is newer.
 */
export const EVENTS_AGENT_HELD = "com.admetos.events.agent.held";
export const EVENTS_AGENT_RELEASED = "com.admetos.events.agent.released";

export const CONSUMED_EVENT_TYPES = [
  EVENTS_AGENT_HELD,
  EVENTS_AGENT_RELEASED,
  GOVERN_AGENT_STATUS_CHANGED,
  GOVERN_AGENT_DELETED,
  PODIUM_ACTION_ITEM_CREATED,
  GOVERN_CALL_APPROVAL_REQUESTED,
  GOVERN_CALL_APPROVAL_DECIDED,
  GOVERN_CALL_APPROVAL_EXECUTED,
  GOVERN_CALL_APPROVAL_ESCALATED,
  ACCOUNTS_MEMBER_REMOVED,
  ACCOUNTS_MEMBER_ROLE_CHANGED,
  ACCOUNTS_MEMBER_TEAMS_CHANGED,
  ACCOUNTS_TEAM_UPDATED,
  ACCOUNTS_TEAM_DELETED,
  ACCOUNTS_ORGANIZATION_DELETED,
  ACCOUNTS_INSTALLATION_REMOVED,
  ACCOUNTS_AGENT_REVOKED,
  ACCOUNTS_PERSON_ERASED,
  ACCOUNTS_SIGNING_KEY_RETIRED,
] as const;

/** TeamId in @admetos/contracts: `tem_` and 26 lowercase base-36 characters. */
export const ADMETOS_TEAM_ID = /^tem_[0-9a-z]{26}$/;
/** MAX_TEAMS_PER_MEMBER in @admetos/contracts. */
const MAX_TEAMS_PER_MEMBER = 32;

/**
 * A footing's teams (contracts TeamIds): distinct, sorted, bounded team ids.
 * Anything else is unreadable, and an unreadable list is never "no teams".
 */
export function readTeams(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length > MAX_TEAMS_PER_MEMBER) return undefined;
  for (let i = 0; i < value.length; i += 1) {
    const id = value[i];
    if (typeof id !== "string" || !ADMETOS_TEAM_ID.test(id)) return undefined;
    if (i > 0 && !((value[i - 1] as string) < id)) return undefined;
  }
  return [...(value as string[])];
}

/** TeamName in @admetos/contracts, read defensively: what is shown, not trusted. */
function readTeamName(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const name = value.trim();
  return name && name.length <= 80 && !/[\u0000-\u001f\u007f<>@]/.test(name) ? name : undefined;
}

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

/** A registry hold on one of Operate's agents. Null: not one, or not well formed. */
export type HoldAction = {
  kind: "held" | "released";
  /** Operate's own agent id, from the subject URN. */
  agentId: string;
  seq: number;
  /** For `held`: pause, or stop. */
  hold?: "pause" | "stop";
};

const OPERATE_AGENT_URN = /^urn:admetos:operate:agent:([A-Za-z0-9._~-]{1,128})$/;

export function holdAction(e: InboundEnvelope): HoldAction | null {
  if (e.type !== EVENTS_AGENT_HELD && e.type !== EVENTS_AGENT_RELEASED) return null;
  const m = OPERATE_AGENT_URN.exec(e.subject ?? "");
  if (!m) return null;
  if (e.type === EVENTS_AGENT_RELEASED) {
    const seq = e.data.seq;
    if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 1) return null;
    if (e.data.urn !== e.subject) return null;
    return { kind: "released", agentId: m[1]!, seq };
  }
  const hold = e.data.hold as Record<string, unknown> | undefined;
  if (!hold || typeof hold !== "object" || hold.urn !== e.subject) return null;
  const seq = hold.seq;
  if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 1) return null;
  if (hold.kind !== "pause" && hold.kind !== "stop") return null;
  return { kind: "held", agentId: m[1]!, seq, hold: hold.kind };
}

/**
 * Whether a hold notice changes anything: only one newer than the last one
 * applied. The registry raises seq on every change, so a redelivery, or an
 * older notice arriving after a newer one, is ignored (`holdNoticeApplies`
 * in @admetos/contracts).
 */
export function holdNoticeApplies(applied: number | undefined, seq: number): boolean {
  return seq > (applied ?? 0);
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

// ── Podium action items ─────────────────────────────────────────────────

/** Where any Admetos record opens, whichever app owns it. */
export const ADMETOS_LINK_BASE = "https://accounts.admetos.org/l/";

/** One Podium action item, as Operate will make it a task. */
export type ActionItem = {
  /** `urn:admetos:podium:action_item:<id>`: the dedupe key. */
  sourceUrn: string;
  title: string;
  /** Epoch ms, when Podium gave a due time. */
  due?: number;
  /** What the task republishes: from the action item, from the call. */
  links: Link[];
  /** The task's description: where it came from, as a link back. */
  description: string;
  /**
   * A held tool call (Govern): the task waits on approval, from this many
   * different people. Absent for ordinary work.
   */
  approvalsRequired?: number;
  /**
   * Admetos ADR 0044: only people in this team may approve it (Govern's
   * `data.approverTeam`). Never an agent, never the requester.
   */
  approverTeamId?: string;
};

/**
 * Podium names the action item in `subject` and sends its card in
 * `data.object` (`is: "work"`), with the call it came from in `data.links`
 * (`rel: "from"`, `is: "meeting"`). Anything that is not that shape is
 * acknowledged and ignored: a task made from a guess is worse than none.
 */
export function actionItem(e: InboundEnvelope): ActionItem | null {
  if (e.type !== PODIUM_ACTION_ITEM_CREATED) return null;
  const subject = parseUrn(e.subject);
  if (!subject || subject.app !== "podium" || subject.kind !== "action_item") {
    return null;
  }
  const object =
    e.data.object && typeof e.data.object === "object"
      ? (e.data.object as Record<string, unknown>)
      : null;
  if (!object || object.is !== "work") return null;
  const title = typeof object.title === "string" ? clip(object.title) : "";
  if (!title) return null;
  const dueMs = typeof object.due === "string" ? Date.parse(object.due) : NaN;

  const call = readLinks(e.data.links).find(
    (l) =>
      l.rel === "from" &&
      (l.is === "meeting" || parseUrn(l.urn)?.kind === "call"),
  );
  const links: Link[] = [
    { rel: "from", urn: e.subject!, is: "work", title },
    ...(call ? [{ rel: "from" as const, urn: call.urn, is: "meeting" as const, ...(call.title ? { title: call.title } : {}) }] : []),
  ];
  const back = `${ADMETOS_LINK_BASE}${call?.urn ?? e.subject}`;
  let description = call?.title
    ? `From the Podium call "${call.title}": ${back}`
    : call
      ? `From a Podium call: ${back}`
      : `From Podium: ${back}`;
  // Review only. Keep personal details in the original call so corrections and erasure still apply.
  const candidate = object.assignee as Record<string, unknown> | null;
  const ref = parseUrn(candidate?.urn);
  if (ref?.app === "podium") {
    if (ref.kind === "member" && candidate?.is === "person") {
      description += `\nReview proposed owner: ${ADMETOS_LINK_BASE}${e.subject}`;
    } else if (ref.kind === "agent" && candidate?.is === "agent") {
      description += `\nReview proposed agent: ${ADMETOS_LINK_BASE}${candidate.urn}`;
    }
  }
  const wording = e.data.dueText;
  if (!Number.isFinite(dueMs) && typeof wording === "string" &&
      /^(?:(?:mon|tues|wednes|thurs|fri|satur|sun)day|today|tomorrow|eod|end of day)$/i.test(wording)) {
    description += `\nConfirm date: ${wording}`;
  }
  return {
    sourceUrn: e.subject!,
    title,
    ...(Number.isFinite(dueMs) ? { due: dueMs } : {}),
    links,
    description,
  };
}

// ── Govern: a tool call held for approval ───────────────────────────────

/** More than this many approvers is not a request a person can act on. */
const MAX_APPROVALS = 10;

/**
 * Govern names the held call in `subject` (`urn:admetos:govern:
 * call_approval:apr_…`) and sends a `work` card titled with the tool and
 * app, due when the hold lapses, with `approvalsRequired` in data. It becomes
 * a task that waits on approval: approving it here, or completing it, is a
 * yes; closing it is a no (Govern reads `task.approved` and
 * `task.completed`). The task links `from` the call approval, which is how
 * Govern finds the call an answer is about. The call's arguments never
 * leave the gateway, so there is nothing more to show.
 */
export function callApproval(e: InboundEnvelope): ActionItem | null {
  if (e.type !== GOVERN_CALL_APPROVAL_REQUESTED) return null;
  const subject = parseUrn(e.subject);
  if (!subject || subject.app !== "govern" || subject.kind !== "call_approval") {
    return null;
  }
  const object =
    e.data.object && typeof e.data.object === "object"
      ? (e.data.object as Record<string, unknown>)
      : null;
  if (!object || object.is !== "work") return null;
  const title = typeof object.title === "string" ? clip(object.title) : "";
  if (!title) return null;
  const dueMs = typeof object.due === "string" ? Date.parse(object.due) : NaN;
  const raw = e.data.approvalsRequired;
  const approvalsRequired =
    typeof raw === "number" && Number.isInteger(raw)
      ? Math.min(Math.max(raw, 1), MAX_APPROVALS)
      : 1;
  // A team that is named but unreadable is refused whole: read as "anyone",
  // it would let people outside the team approve.
  const team = e.data.approverTeam;
  if (team !== undefined && (typeof team !== "string" || !ADMETOS_TEAM_ID.test(team))) return null;
  return {
    sourceUrn: e.subject!,
    title,
    ...(Number.isFinite(dueMs) ? { due: dueMs } : {}),
    links: [{ rel: "from", urn: e.subject!, is: "work", title }],
    description: heldDescription(approvalsRequired, e.subject!, team === undefined ? undefined : "the team"),
    approvalsRequired,
    ...(team === undefined ? {} : { approverTeamId: team }),
  };
}

/** A held call's task description: who it waits on, and a link to its details. `team` names the team when there is one. */
export function heldDescription(approvalsRequired: number, subject: string, team?: string): string {
  const who = team === undefined
    ? approvalsRequired === 1 ? "someone approves" : `${approvalsRequired} people approve`
    : approvalsRequired === 1 ? `someone in ${team} approves` : `${approvalsRequired} people in ${team} approve`;
  return `Held until ${who} it. Details: ${ADMETOS_LINK_BASE}${subject}`;
}

/** ApprovalHandle in @admetos/contracts: `apr_` and 26 base32 characters. */
const APPROVAL_HANDLE = /^apr_[0-9a-z]{26}$/;

/** Where a held call ended up, for the task that asked people about it. */
export type CallApprovalUpdate = {
  /** `urn:admetos:govern:call_approval:<handle>`: the task links `from` it. */
  sourceUrn: string;
  status: CallApprovalStatus;
};

const DECIDED: readonly string[] = ["approved", "denied", "expired"];
const EXECUTED: readonly string[] = ["executed", "failed", "refused"];

/**
 * Govern's `call_approval.decided` (`data.status`) and `.executed`
 * (`data.outcome`) name the held call in `subject`, as the request did.
 * Anything else, or a `data.handle` that disagrees with the subject, is
 * acknowledged and ignored.
 */
export function callApprovalUpdate(e: InboundEnvelope): CallApprovalUpdate | null {
  const field =
    e.type === GOVERN_CALL_APPROVAL_DECIDED
      ? { key: "status", allowed: DECIDED }
      : e.type === GOVERN_CALL_APPROVAL_EXECUTED
        ? { key: "outcome", allowed: EXECUTED }
        : null;
  if (!field) return null;
  const subject = parseUrn(e.subject);
  if (
    !subject ||
    subject.app !== "govern" ||
    subject.kind !== "call_approval" ||
    !APPROVAL_HANDLE.test(subject.id)
  ) {
    return null;
  }
  if (e.data.handle !== undefined && e.data.handle !== subject.id) return null;
  const value = e.data[field.key];
  if (typeof value !== "string" || !field.allowed.includes(value)) return null;
  return { sourceUrn: e.subject!, status: value as CallApprovalStatus };
}

/** A held call's approving team handed it to the org's admins (Govern's `call_approval.escalated`). */
export type CallApprovalEscalation = {
  /** `urn:admetos:govern:call_approval:<handle>`: the task links `from` it. */
  sourceUrn: string;
  /** The team it was held for; only a task held for that team moves. */
  team: string;
};

/**
 * Govern names the held call in `subject` and the team in `data.team`, with
 * `data.reason` `team_unreachable`. Anything else is acknowledged and ignored.
 */
export function callApprovalEscalation(e: InboundEnvelope): CallApprovalEscalation | null {
  if (e.type !== GOVERN_CALL_APPROVAL_ESCALATED) return null;
  const subject = parseUrn(e.subject);
  if (!subject || subject.app !== "govern" || subject.kind !== "call_approval" || !APPROVAL_HANDLE.test(subject.id)) {
    return null;
  }
  if (e.data.handle !== undefined && e.data.handle !== subject.id) return null;
  if (e.data.reason !== "team_unreachable") return null;
  const team = e.data.team;
  if (typeof team !== "string" || !ADMETOS_TEAM_ID.test(team)) return null;
  return { sourceUrn: e.subject!, team };
}

/** A held call's description once it went to the admins. */
export function adminsDescription(approvalsRequired: number, subject: string): string {
  const who = approvalsRequired === 1 ? "an admin approves" : `${approvalsRequired} admins approve`;
  return `Held until ${who} it. Details: ${ADMETOS_LINK_BASE}${subject}`;
}

// ── Accounts: access ending or narrowing ────────────────────────────────

/** An Admetos person id, the subject Operate stores in `clerkId` columns. */
const ADMETOS_USER_ID = /^usr_[A-Za-z0-9]{8,64}$/;
const ROLES = ["owner", "admin", "member"] as const;
type Role = (typeof ROLES)[number];

/** A membership version as Accounts stamps it: a whole number from 1. Anything else reads as unstamped. */
export function readMembershipVersion(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1
    ? value
    : undefined;
}

/**
 * The contracts rule, copied because Operate does not depend on the Admetos
 * packages (the vendored conformance kit checks it): a change applies when it
 * is not older than the newest one applied; an unstamped change applies only
 * while nothing stamped has been.
 */
export function membershipChangeApplies(
  mark: number | undefined,
  version: number | undefined,
): boolean {
  if (version === undefined) return mark === undefined;
  return mark === undefined || version >= mark;
}

/** What one Accounts event asks of the workspace mirroring its org. */
export type AccountsAction =
  | {
      kind: "member_removed";
      userId: string;
      reason: "removed" | "left";
      membershipVersion?: number;
    }
  | {
      kind: "member_role_changed";
      userId: string;
      role: Role;
      membershipVersion?: number;
      /** The person's teams at that version (ADR 0042); absent from a role change sent before teams. */
      teams?: string[];
    }
  | { kind: "team_updated"; teamId: string; name: string }
  | { kind: "team_deleted"; teamId: string }
  | { kind: "person_erased"; userId: string; membershipVersion?: number }
  | { kind: "organization_deleted" }
  | { kind: "installation_removed" }
  | { kind: "agent_revoked"; admetosAgentId: string };

/**
 * Accounts' lifecycle events, read by their contracts payloads
 * (ACCOUNTS_EVENT_DATA). Every payload names its workspace in `data.org`; one
 * that disagrees with the envelope's org is ignored rather than applied to
 * either. An installation removed for another app is not about Operate.
 */
export function accountsAction(e: InboundEnvelope): AccountsAction | null {
  if (e.data.org !== e.orgid) return null;
  const userId = typeof e.data.userId === "string" ? e.data.userId : "";
  // Accounts' version of the membership (contracts MembershipVersion); a
  // product applies nothing older than what it already applied.
  const version = readMembershipVersion(e.data.membershipVersion);
  const stamped = version === undefined ? {} : { membershipVersion: version };
  switch (e.type) {
    case ACCOUNTS_MEMBER_REMOVED:
      return ADMETOS_USER_ID.test(userId)
        ? {
            kind: "member_removed",
            userId,
            reason: e.data.reason === "left" ? "left" : "removed",
            ...stamped,
          }
        : null;
    case ACCOUNTS_MEMBER_ROLE_CHANGED: {
      const role = (ROLES as readonly unknown[]).includes(e.data.role)
        ? (e.data.role as Role)
        : null;
      const teams = e.data.teams === undefined ? undefined : readTeams(e.data.teams);
      // A list that is there but unreadable is refused whole, rather than read as no teams.
      if (e.data.teams !== undefined && !teams) return null;
      return ADMETOS_USER_ID.test(userId) && role
        ? { kind: "member_role_changed", userId, role, ...stamped, ...(teams ? { teams } : {}) }
        : null;
    }
    case ACCOUNTS_MEMBER_TEAMS_CHANGED: {
      // A whole footing: role, teams and a version, or nothing.
      const role = (ROLES as readonly unknown[]).includes(e.data.role)
        ? (e.data.role as Role)
        : null;
      const teams = readTeams(e.data.teams);
      return ADMETOS_USER_ID.test(userId) && role && teams && version !== undefined
        ? { kind: "member_role_changed", userId, role, membershipVersion: version, teams }
        : null;
    }
    case ACCOUNTS_TEAM_UPDATED: {
      const teamId = typeof e.data.teamId === "string" ? e.data.teamId : "";
      const name = readTeamName(e.data.name);
      return ADMETOS_TEAM_ID.test(teamId) && name ? { kind: "team_updated", teamId, name } : null;
    }
    case ACCOUNTS_TEAM_DELETED: {
      const teamId = typeof e.data.teamId === "string" ? e.data.teamId : "";
      return ADMETOS_TEAM_ID.test(teamId) ? { kind: "team_deleted", teamId } : null;
    }
    case ACCOUNTS_PERSON_ERASED:
      return ADMETOS_USER_ID.test(userId)
        ? { kind: "person_erased", userId, ...stamped }
        : null;
    case ACCOUNTS_ORGANIZATION_DELETED:
      return { kind: "organization_deleted" };
    case ACCOUNTS_INSTALLATION_REMOVED:
      return e.data.appId === OPERATE_APP_ID ? { kind: "installation_removed" } : null;
    case ACCOUNTS_AGENT_REVOKED: {
      const id = typeof e.data.agentId === "string" ? e.data.agentId : "";
      return GOVERN_AGENT_ID.test(id) ? { kind: "agent_revoked", admetosAgentId: id } : null;
    }
    default:
      return null;
  }
}

// ── Erasure (ADR 0020) ──────────────────────────────────────────────────

/** `@[Name](actorId)`, the mention token (_markdown.ts MENTION). */
const MENTION_TOKEN = /@\[([^\]\n]+)\]\(([^)\s]+)\)/g;

/**
 * `text` with every mention token pointing at `userId` renamed to Former
 * member, and the names those tokens carried, so the copies that hold only a
 * name can be found by them. Tokens for anyone else stay as written.
 */
export function eraseMentionTokens(
  text: string,
  userId: string,
): { text: string; names: string[] } {
  const names: string[] = [];
  const out = text.replace(MENTION_TOKEN, (whole, name: string, id: string) => {
    if (id.trim() !== userId) return whole;
    const n = name.trim();
    if (n && n !== FORMER_MEMBER) names.push(n);
    return `@[${FORMER_MEMBER}](${id})`;
  });
  return { text: out, names };
}

function erasable(names: Iterable<string>): string[] {
  return [...new Set(names)]
    .filter((n) => n && n !== FORMER_MEMBER)
    .sort((a, b) => b.length - a.length);
}

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * A preview with the token already flattened (`@Ada Lovelace`, as inbox
 * snippets and notification bodies hold it): each of `names` written as a
 * whole `@name` becomes `@Former member`. Longest first, so a full name is
 * not half-replaced by its first word.
 */
export function eraseMentionNames(text: string, names: Iterable<string>): string {
  let out = text;
  for (const name of erasable(names)) {
    out = out.replace(
      new RegExp(`@${escapeRegExp(name)}(?![\\p{L}\\p{N}_])`, "gu"),
      `@${FORMER_MEMBER}`,
    );
  }
  return out;
}

/** "Ada mentioned you": a notification title that opens with one of `names`. */
export function eraseLeadingName(title: string, names: Iterable<string>): string {
  for (const name of erasable(names)) {
    if (title.startsWith(`${name} `)) {
      return `${FORMER_MEMBER}${title.slice(name.length)}`;
    }
  }
  return title;
}
