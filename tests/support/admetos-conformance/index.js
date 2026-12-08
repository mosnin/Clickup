// Vendored from the Admetos repository (https://github.com/mosnin/Admetos), Apache-2.0:
// platform/packages/conformance/src, with the parts of platform/packages/contracts/src and
// platform/packages/sdk/src it uses bundled in.
// commit: 22d2f452be9e8d09207a35f5519f869027617532
// built with esbuild 0.28.2 by scripts/vendor-admetos-conformance.mjs. Do not edit by hand.
// content-sha256: 95901cc7b51d7abefe4c85423805bce1cdceab3e3a9fd6d8c37617a10f5ae297
// platform/packages/contracts/src/ids.ts
import { z } from "zod";
var Slug = z.string().min(2).max(40).regex(/^[a-z][a-z0-9-]*[a-z0-9]$/, "lowercase letters, digits and hyphens");
var UserId = z.string().regex(/^usr_[A-Za-z0-9]{8,64}$/);
var OrgId = z.string().regex(/^org_[A-Za-z0-9]{8,64}$/);
var AgentId = z.string().regex(/^agt_[A-Za-z0-9_]{8,64}$/);
var ActorType = z.enum(["user", "agent", "system"]);
var Actor = z.object({
  type: ActorType,
  id: z.string().min(1).max(128),
  name: z.string().max(200).optional()
});

// platform/packages/contracts/src/scopes.ts
import { z as z2 } from "zod";
var SCOPES = {
  openid: "Sign in",
  profile: "Name and avatar",
  email: "Email address",
  offline_access: "Stay signed in",
  "org:read": "Read the workspace's name, members and installed apps",
  "org:admin": "Manage members, apps and billing",
  "events:publish": "Publish events for this app",
  "events:subscribe": "Receive events other apps publish",
  "events:read": "See the workspace's activity",
  "context:read": "Read company context (Company OS, Stored)",
  "context:write": "Write company context",
  "agents:read": "See the workspace's verified agents",
  "agents:act": "Act as an agent the workspace verified",
  "wallet:read": "Read the workspace wallet balance",
  "wallet:charge": "Charge the workspace wallet within its limits",
  "wallet:govern": "Set the workspace wallet's budgets and caps",
  "realtime:subscribe": "Receive live updates"
};
var Scope = z2.enum(Object.keys(SCOPES));
var PERSON_SCOPES = ["openid", "profile", "email", "offline_access", "org:admin"];

// platform/packages/contracts/src/tokens.ts
import { z as z3 } from "zod";
var ADMETOS_ISSUER = "https://accounts.admetos.org";
var MemberRole = z3.enum(["owner", "admin", "member"]);
var APP_ROLE = "app";
var AGENT_ROLE = "agent";
var OrgClaim = z3.object({
  id: z3.string().min(1),
  slug: Slug,
  name: z3.string().min(1).max(200),
  role: z3.enum([...MemberRole.options, APP_ROLE, AGENT_ROLE])
});
var ActClaim = z3.lazy(
  () => z3.object({ sub: z3.string().min(1), act: ActClaim.optional() })
);
var AccessTokenClaims = z3.object({
  iss: z3.string().url(),
  sub: z3.string().min(1),
  aud: z3.union([z3.string(), z3.array(z3.string()).min(1)]),
  exp: z3.number().int(),
  iat: z3.number().int(),
  jti: z3.string().min(8),
  client_id: z3.string().min(1),
  /** The app the client belongs to, by manifest id. A web and a native client of one app share it; the event bus knows apps by it. */
  app: z3.string().min(1).optional(),
  scope: z3.string(),
  org: OrgClaim,
  act: ActClaim.optional(),
  /** Session id; back-channel logout revokes by it. */
  sid: z3.string().optional()
});
var IdTokenClaims = z3.object({
  iss: z3.string().url(),
  sub: z3.string().min(1),
  aud: z3.union([z3.string(), z3.array(z3.string())]),
  exp: z3.number().int(),
  iat: z3.number().int(),
  nonce: z3.string().optional(),
  sid: z3.string().optional(),
  email: z3.string().email().optional(),
  email_verified: z3.boolean().optional(),
  name: z3.string().optional(),
  picture: z3.string().url().optional(),
  org: OrgClaim.optional()
});
var LogoutTokenClaims = z3.object({
  iss: z3.string().url(),
  aud: z3.union([z3.string(), z3.array(z3.string())]),
  iat: z3.number().int(),
  jti: z3.string(),
  sid: z3.string().optional(),
  sub: z3.string().optional(),
  events: z3.object({ "http://schemas.openid.net/event/backchannel-logout": z3.object({}) })
}).refine((v) => v.sid || v.sub, "logout token needs sid or sub");
var AGENT_SUBJECT_PREFIX = "agent:";
function agentSubject(agentId) {
  return `${AGENT_SUBJECT_PREFIX}${agentId}`;
}
function agentIdFromSubject(sub) {
  if (!sub.startsWith(AGENT_SUBJECT_PREFIX)) return null;
  const id = sub.slice(AGENT_SUBJECT_PREFIX.length);
  return AgentId.safeParse(id).success ? id : null;
}
var AgentClaim = z3.object({ id: AgentId, name: z3.string().min(1).max(200) });
var AgentTokenClaims = z3.object({
  iss: z3.string().url(),
  sub: z3.string().startsWith(AGENT_SUBJECT_PREFIX),
  /** Exactly one app: one token per audience. */
  aud: z3.union([z3.string().min(1), z3.array(z3.string().min(1)).length(1)]),
  exp: z3.number().int(),
  iat: z3.number().int(),
  jti: z3.string().min(8),
  /** The client that asked: Govern's. */
  client_id: z3.string().min(1),
  /** The app that asked, by manifest id: `AGENT_AUTHORITY_APP`. */
  app: z3.string().min(1),
  scope: z3.string(),
  org: OrgClaim.extend({ role: z3.literal(AGENT_ROLE) }),
  agent: AgentClaim,
  /** An agent token is not delegated and belongs to no browser session. */
  act: z3.undefined().optional(),
  sid: z3.undefined().optional()
}).refine((c) => agentIdFromSubject(c.sub) === c.agent.id, "sub must be agent:<agent.id>");

// platform/packages/contracts/src/events.ts
import { z as z4 } from "zod";
var EVENT_TYPE_PATTERN = /^com\.admetos\.[a-z][a-z0-9-]*\.[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/;
var EVENT_SOURCE_PATTERN = /^adm:\/\/[a-z][a-z0-9-]*(\/[A-Za-z0-9._~-]{1,128})?$/;
var MAX_INLINE_DATA_BYTES = 64 * 1024;
var MAX_HOP_LIMIT = 16;
var MAX_ORIGIN_CHAIN_ENTRIES = MAX_HOP_LIMIT;
var MAX_ORIGIN_CHAIN_CHARS = 8192;
function stableHash(text) {
  let h1 = 2166136261;
  let h2 = 16777619;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 16777619) >>> 0;
    h2 = Math.imul(h2 ^ c, 1540483477) >>> 0;
  }
  return `${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`;
}
var CHAIN_ENTRY = /^(user|agent|system):([^\s#]{1,400})#([0-9a-f]{16})$/;
function parseOriginChain(value) {
  if (value === void 0 || value === "") return [];
  const parts = value.split(" ");
  if (parts.length > MAX_ORIGIN_CHAIN_ENTRIES) return null;
  const out = [];
  for (const p of parts) {
    const m = CHAIN_ENTRY.exec(p);
    if (!m) return null;
    let actorid;
    try {
      actorid = decodeURIComponent(m[2]);
    } catch {
      return null;
    }
    out.push({ actortype: m[1], actorid, fingerprint: m[3] });
  }
  return out;
}
function formatOriginChain(entries) {
  const kept = entries.slice(-MAX_ORIGIN_CHAIN_ENTRIES);
  if (!kept.length) return void 0;
  return kept.map((e) => `${e.actortype}:${encodeURIComponent(e.actorid)}#${e.fingerprint}`).join(" ");
}
var EventEnvelope = z4.object({
  specversion: z4.literal("1.0"),
  id: z4.string().min(8).max(128),
  source: z4.string().regex(EVENT_SOURCE_PATTERN),
  type: z4.string().regex(EVENT_TYPE_PATTERN).max(200),
  time: z4.string().datetime({ offset: true }),
  subject: z4.string().max(256).optional(),
  datacontenttype: z4.literal("application/json").default("application/json"),
  dataschema: z4.string().url().optional(),
  data: z4.record(z4.string(), z4.unknown()).optional(),
  /** CloudEvents dataref extension: where an externalized payload lives. */
  dataref: z4.string().url().optional(),
  // Admetos extensions (CloudEvents requires lowercase alphanumeric names).
  orgid: z4.string().min(1).max(128),
  actortype: ActorType,
  actorid: z4.string().min(1).max(128),
  /** W3C trace context, so a chain of events across products is one trace. */
  traceparent: z4.string().regex(/^[0-9a-f]{2}-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/).optional(),
  /** Id of the consent grant that lets this event cross into another org. */
  consentid: z4.string().max(128).optional(),
  /** Id of the event that caused this one. */
  causationid: z4.string().max(128).optional(),
  // Event safety (ADR 0024). All optional: an envelope without them is an
  // origin event, exactly as before. `deriveEvent` in `@admetos/sdk/safety`
  // stamps them from the triggering event; the bus recomputes them from the
  // cause it holds, so a publisher cannot lower them.
  /** Derived hops since the origin event (0 or absent at the origin). The bus refuses one over the org's hop limit. */
  hopcount: z4.number().int().min(0).max(1e3).optional(),
  /** Id of the origin event of this causal chain: every event a trigger leads to shares it. */
  correlationid: z4.string().min(1).max(128).optional(),
  /** The chain's ancestors, oldest first: `<actortype>:<actorid>#<fingerprint>` per hop, space separated (see `OriginChain`). */
  originchain: z4.string().max(MAX_ORIGIN_CHAIN_CHARS).refine((s) => parseOriginChain(s) !== null, "malformed originchain").optional(),
  /** The publisher's idempotency key. The bus stores one event per (org, publishing app, key) and answers a repeat with the first id. */
  idempotencykey: z4.string().regex(/^[\x21-\x7e]{1,200}$/).optional(),
  /** Set by the bus: this event's position among its subject's events in the org, from 1. A publisher's value is replaced. */
  subjectseq: z4.number().int().min(1).optional()
}).refine((e) => !(e.data && e.dataref), "data and dataref are exclusive");
function appFromSource(source) {
  const m = /^adm:\/\/([a-z][a-z0-9-]*)/.exec(source);
  if (!m?.[1]) throw new Error(`invalid event source: ${source}`);
  return m[1];
}
function appFromType(type) {
  const part = type.split(".")[2];
  if (!part) throw new Error(`invalid event type: ${type}`);
  return part;
}
var ActivityItem = z4.object({
  id: z4.string().min(8).max(128),
  type: z4.string().regex(EVENT_TYPE_PATTERN).max(200),
  subject: z4.string().max(256).nullish(),
  source: z4.string().regex(EVENT_SOURCE_PATTERN),
  time: z4.string().datetime({ offset: true }),
  actortype: ActorType
});
var TypeFilter = z4.string().regex(/^com\.admetos\.([a-z0-9_.-]+|\*)(\.\*)?$/);
function matchesFilter(filter, type) {
  if (filter === "com.admetos.*") return true;
  if (filter.endsWith(".*")) return type.startsWith(filter.slice(0, -1));
  return filter === type;
}
function dataBytes(data) {
  return new TextEncoder().encode(JSON.stringify(data ?? null)).length;
}
var ACCOUNTS_APP = "accounts";
var ACCOUNTS_EVENT_TYPES = {
  memberRemoved: "com.admetos.accounts.member.removed",
  memberRoleChanged: "com.admetos.accounts.member.role_changed",
  organizationDeleted: "com.admetos.accounts.organization.deleted",
  installationRemoved: "com.admetos.accounts.installation.removed",
  agentRevoked: "com.admetos.accounts.agent.revoked",
  personErased: "com.admetos.accounts.person.erased"
};
function accountsUrn(kind, id) {
  return `urn:admetos:${ACCOUNTS_APP}:${kind}:${id}`;
}
var Id = z4.string().min(1).max(128);
var Role = z4.enum(["owner", "admin", "member"]);
var MemberRemovedData = z4.object({ org: Id, memberId: Id, userId: Id, role: Role, reason: z4.enum(["removed", "left"]), by: Id });
var MemberRoleChangedData = z4.object({ org: Id, memberId: Id, userId: Id, role: Role, previousRole: Role, by: Id });
var OrganizationDeletedData = z4.object({ org: Id, by: Id });
var InstallationRemovedData = z4.object({ org: Id, appId: Id, installationId: Id, by: Id });
var AgentRevokedData = z4.object({ org: Id, agentId: Id, by: Id });
var PersonErasedData = z4.object({ org: Id, userId: Id, by: Id });
var ACCOUNTS_EVENT_DATA = {
  [ACCOUNTS_EVENT_TYPES.memberRemoved]: MemberRemovedData,
  [ACCOUNTS_EVENT_TYPES.memberRoleChanged]: MemberRoleChangedData,
  [ACCOUNTS_EVENT_TYPES.organizationDeleted]: OrganizationDeletedData,
  [ACCOUNTS_EVENT_TYPES.installationRemoved]: InstallationRemovedData,
  [ACCOUNTS_EVENT_TYPES.agentRevoked]: AgentRevokedData,
  [ACCOUNTS_EVENT_TYPES.personErased]: PersonErasedData
};

// platform/packages/contracts/src/realtime.ts
import { z as z5 } from "zod";
var CHANNEL_PATTERN = /^org:[A-Za-z0-9_-]{1,128}:[a-z0-9:_-]{1,200}$/;
var Channel = z5.string().regex(CHANNEL_PATTERN);
var SubscribeGrant = z5.object({
  orgId: z5.string().min(1),
  clientId: z5.string().min(1).max(128),
  channels: z5.array(Channel).min(1).max(20),
  ttlSeconds: z5.number().int().min(60).max(3600)
});

// platform/packages/contracts/src/manifest.ts
import { z as z9 } from "zod";

// platform/packages/contracts/src/mcp.ts
var MCP_AUDIENCE = "urn:admetos:mcp";
var MCP_GATEWAY_APP = "mcp";
var MCP_SCOPES = Object.keys(SCOPES).filter((s) => !PERSON_SCOPES.includes(s));
var MCP_CLIENT_SCOPES = ["openid", "offline_access", ...MCP_SCOPES];

// platform/packages/contracts/src/billing.ts
import { z as z6 } from "zod";
var BILLING_CURRENCY = "USD";
var CREDIT_MICROS = 1e3;
var BILLING_APP = "billing";
var MAX_MICROS = 1e15;
var Micros = z6.number().int().nonnegative().max(MAX_MICROS);
var PositiveMicros = z6.number().int().positive().max(MAX_MICROS);
var PositiveCredits = z6.number().int().positive().max(MAX_MICROS / CREDIT_MICROS);
var Amount = z6.object({ credits: PositiveCredits.optional(), micros: PositiveMicros.optional() }).refine((a) => a.credits === void 0 !== (a.micros === void 0), "give exactly one of credits or micros");
var IdempotencyKey = z6.string().min(1).max(200).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
var MeterKey = z6.string().min(1).max(64).regex(/^[a-z][a-z0-9_.-]*$/);
var MeterQuantity = z6.string().max(40).regex(/^(0|[1-9][0-9]{0,19})(\.[0-9]{1,6})?$/);
var Description = z6.string().max(200);
var UsageRequest = z6.object({
  idempotencyKey: IdempotencyKey,
  /** The agent that spent, by its Govern id. The product attests it from the agent token it verified. */
  agentId: AgentId.optional(),
  meter: MeterKey,
  quantity: MeterQuantity.optional(),
  description: Description.optional()
}).and(Amount);
var HOLD_MIN_TTL_SECONDS = 30;
var HOLD_MAX_TTL_SECONDS = 7 * 24 * 3600;
var HOLD_DEFAULT_TTL_SECONDS = 15 * 60;
var HoldRequest = z6.object({
  idempotencyKey: IdempotencyKey,
  agentId: AgentId.optional(),
  meter: MeterKey.optional(),
  description: Description.optional(),
  ttlSeconds: z6.number().int().min(HOLD_MIN_TTL_SECONDS).max(HOLD_MAX_TTL_SECONDS).default(HOLD_DEFAULT_TTL_SECONDS)
}).and(Amount);
var CaptureRequest = z6.object({
  idempotencyKey: IdempotencyKey,
  meter: MeterKey.optional(),
  quantity: MeterQuantity.optional(),
  description: Description.optional(),
  final: z6.boolean().default(false)
}).and(Amount);
var BudgetWindow = z6.enum(["day", "month", "total"]);
var BudgetSubject = z6.discriminatedUnion("kind", [
  z6.object({ kind: z6.literal("org") }),
  z6.object({ kind: z6.literal("app"), app: Slug }),
  z6.object({ kind: z6.literal("agent"), agentId: AgentId })
]);
var BudgetRequest = z6.object({
  subject: BudgetSubject,
  window: BudgetWindow,
  limitCredits: PositiveCredits.nullable(),
  perActionCredits: PositiveCredits.nullable().default(null)
}).refine((b) => b.limitCredits !== null || b.perActionCredits !== null, "a budget needs a limit or a per-action cap");
var ChallengeRequest = z6.object({ credits: PositiveCredits });
var CardTopupRequest = z6.object({
  credits: PositiveCredits.refine((c) => c % 10 === 0, "card top-ups are whole cents: a multiple of 10 credits"),
  successUrl: z6.string().url().max(2048).startsWith("https://"),
  cancelUrl: z6.string().url().max(2048).startsWith("https://")
});
var ImportRequest = z6.object({
  idempotencyKey: IdempotencyKey,
  /** The product's own id for the wallet it is retiring. A legacy wallet imports at most once. */
  legacyWalletId: z6.string().min(1).max(200),
  /** The balance moved, converted exactly (`usdDecimalToMicros`, `centsToMicros`, `creditsToMicros`). A zero balance needs no import. */
  micros: PositiveMicros,
  description: Description.optional()
});
var ReversalRequest = z6.object({
  idempotencyKey: IdempotencyKey,
  /** Why, in the operator's words. Shown on the ledger line to the workspace. */
  reason: z6.string().min(1).max(200)
}).and(Amount);
var TxReference = z6.string().min(1).max(200).regex(/^[A-Za-z0-9][A-Za-z0-9:._-]*$/);
var SettlementResolution = z6.discriminatedUnion("outcome", [
  z6.object({
    outcome: z6.literal("settled"),
    idempotencyKey: IdempotencyKey,
    txReference: TxReference,
    /** Why, in the operator's words: what was checked. Recorded in the audit log. */
    reason: z6.string().min(1).max(200)
  }),
  z6.object({
    outcome: z6.literal("failed"),
    idempotencyKey: IdempotencyKey,
    reason: z6.string().min(1).max(200)
  })
]);
var LEDGER_KINDS = ["topup", "import", "usage", "hold", "capture", "release", "reversal"];
var LedgerKind = z6.enum(LEDGER_KINDS);
var LedgerEntry = z6.object({
  id: z6.string(),
  kind: LedgerKind,
  amountMicros: z6.number().int(),
  heldMicros: z6.number().int(),
  balanceAfterMicros: z6.number().int(),
  heldAfterMicros: z6.number().int(),
  app: z6.string().nullable(),
  agentId: z6.string().nullable(),
  holdId: z6.string().nullable(),
  meter: z6.string().nullable(),
  quantity: z6.string().nullable(),
  description: z6.string().nullable(),
  ref: z6.string().nullable(),
  at: z6.string().datetime({ offset: true })
});
var Wallet = z6.object({
  orgId: z6.string(),
  currency: z6.literal(BILLING_CURRENCY),
  balanceMicros: z6.number().int(),
  heldMicros: z6.number().int(),
  availableMicros: z6.number().int(),
  /** Whole credits that can be spent or held now. */
  availableCredits: z6.number().int()
});
var HOLD_STATES = ["open", "captured", "released", "expired"];
var Hold = z6.object({
  id: z6.string(),
  state: z6.enum(HOLD_STATES),
  amountMicros: z6.number().int(),
  capturedMicros: z6.number().int(),
  remainingMicros: z6.number().int(),
  agentId: z6.string().nullable(),
  meter: z6.string().nullable(),
  expiresAt: z6.string().datetime({ offset: true })
});
var Budget = z6.object({
  id: z6.string(),
  subject: BudgetSubject,
  window: BudgetWindow,
  limitCredits: z6.number().int().nullable(),
  perActionCredits: z6.number().int().nullable(),
  /** Spent and held in the current window. */
  usedMicros: z6.number().int(),
  heldMicros: z6.number().int()
});
var SETTLEMENT_STATES = ["pending", "settled", "failed", "needs_operator"];
var SettlementState = z6.enum(SETTLEMENT_STATES);
var OperatorSettlement = z6.object({
  nonce: z6.string(),
  intentId: z6.string(),
  orgId: z6.string(),
  state: SettlementState,
  micros: z6.number().int(),
  facilitator: z6.string(),
  /** The transaction the facilitator reported, when it reported one. */
  facilitatorTx: z6.string().nullable(),
  payer: z6.string().nullable(),
  reason: z6.string().nullable(),
  reconcileAttempts: z6.number().int(),
  createdAt: z6.string().datetime({ offset: true }),
  updatedAt: z6.string().datetime({ offset: true })
});
var X402_VERSION = 1;
var PaymentRequirements = z6.object({
  scheme: z6.literal("exact"),
  network: z6.string(),
  /** Atomic units of `asset`, as a decimal string. */
  maxAmountRequired: z6.string().regex(/^[1-9][0-9]*$/),
  /** Where to send the signed `X-PAYMENT`: a top-up intent of exactly one workspace's wallet. */
  resource: z6.string().url(),
  description: z6.string(),
  mimeType: z6.literal("application/json"),
  payTo: z6.string(),
  maxTimeoutSeconds: z6.number().int().positive(),
  asset: z6.string(),
  extra: z6.object({
    name: z6.string(),
    version: z6.string(),
    decimals: z6.number().int(),
    credits: z6.number().int(),
    orgId: z6.string(),
    intentId: z6.string(),
    displayAmount: z6.string()
  })
});
var PaymentRequired = z6.object({
  x402Version: z6.literal(X402_VERSION),
  accepts: z6.array(PaymentRequirements).min(1),
  error: z6.string().optional()
});
var PaymentPayload = z6.object({
  x402Version: z6.number().int(),
  scheme: z6.string(),
  network: z6.string(),
  payload: z6.object({
    signature: z6.string().max(1024).optional(),
    authorization: z6.object({
      from: z6.string().max(128).optional(),
      to: z6.string().max(128).optional(),
      value: z6.string().max(80).optional(),
      validAfter: z6.string().max(40).optional(),
      validBefore: z6.string().max(40).optional(),
      nonce: z6.string().max(200).optional()
    }).optional()
  }).passthrough()
});
var BillingEventData = z6.object({
  kind: LedgerKind,
  app: z6.string().nullable(),
  agentId: z6.string().nullable(),
  holdId: z6.string().nullable(),
  meter: z6.string().nullable(),
  amountMicros: z6.number().int(),
  heldMicros: z6.number().int(),
  balanceAfterMicros: z6.number().int(),
  heldAfterMicros: z6.number().int()
});

// platform/packages/contracts/src/agents.ts
var AGENT_LAYER_APP = "agents";

// platform/packages/contracts/src/objects.ts
import { z as z7 } from "zod";
var UNIVERSAL_KINDS = [
  "person",
  // someone you work with: a contact, a member, a lead
  "organization",
  // a company, a customer account, a group outside the workspace
  "agent",
  // an AI worker with an identity
  "work",
  // something to get done: a task, issue, ticket, action item
  "document",
  // something written: a page, note, spec, post, memory
  "thread",
  // a conversation: a channel, DM, email thread, form session
  "message",
  // one thing said in a thread
  "meeting",
  // a time people and agents meet: a call, a calendar event
  "run",
  // one execution: an agent run, a pipeline, a deploy, a campaign send
  "file"
  // bytes with a name: a recording, an upload, an export
];
var UniversalKind = z7.enum(UNIVERSAL_KINDS);
var ObjectKind = z7.string().regex(/^[a-z][a-z0-9_]{0,39}$/, "lowercase letters, digits and underscores");
var ObjectLocalId = z7.string().regex(/^[A-Za-z0-9._~-]{1,128}$/);
var OBJECT_URN_PATTERN = /^urn:admetos:([a-z][a-z0-9-]*[a-z0-9]):([a-z][a-z0-9_]{0,39}):([A-Za-z0-9._~-]{1,128})$/;
var ObjectUrn = z7.string().max(256).regex(OBJECT_URN_PATTERN, "urn:admetos:<app>:<kind>:<id>");
function parseUrn(urn) {
  const m = OBJECT_URN_PATTERN.exec(urn);
  if (!m || !Slug.safeParse(m[1]).success) return null;
  return { app: m[1], kind: m[2], id: m[3] };
}
var LINK_RELATIONS = [
  "from",
  // this was made from that (an action item from a call, a task from a form answer)
  "about",
  // this concerns that (a note about a person, a deal about a company)
  "part_of",
  // this belongs inside that (a message in a thread, a run of a task)
  "blocks",
  // that cannot finish until this does
  "mentions",
  // this names that in passing
  "result_of",
  // this is what that produced (a document a run wrote)
  "same_as"
  // the same thing recorded in two apps
];
var LinkRelation = z7.enum(LINK_RELATIONS);
var Ref = z7.object({
  urn: ObjectUrn,
  is: UniversalKind.optional(),
  title: z7.string().max(200).optional()
});
var Link = Ref.extend({ rel: LinkRelation });
var MAX_LINKS = 20;
var isoTime = z7.string().datetime({ offset: true });
var ObjectCard = z7.discriminatedUnion("is", [
  z7.object({
    is: z7.literal("person"),
    title: z7.string().max(200),
    email: z7.string().email().max(254).optional(),
    org: z7.string().max(200).optional(),
    organization: Ref.optional()
  }),
  z7.object({ is: z7.literal("organization"), title: z7.string().max(200), domain: z7.string().max(253).optional() }),
  z7.object({ is: z7.literal("agent"), title: z7.string().max(200), status: z7.enum(["active", "paused", "stopped"]).optional() }),
  z7.object({
    is: z7.literal("work"),
    title: z7.string().max(200),
    state: z7.enum(["open", "active", "done", "canceled"]),
    due: isoTime.optional(),
    assignee: Ref.optional()
  }),
  z7.object({ is: z7.literal("document"), title: z7.string().max(200), excerpt: z7.string().max(500).optional() }),
  z7.object({ is: z7.literal("thread"), title: z7.string().max(200) }),
  z7.object({ is: z7.literal("message"), title: z7.string().max(200), author: Ref.optional(), at: isoTime.optional() }),
  z7.object({ is: z7.literal("meeting"), title: z7.string().max(200), starts: isoTime.optional(), ends: isoTime.optional() }),
  z7.object({ is: z7.literal("run"), title: z7.string().max(200), state: z7.enum(["queued", "running", "succeeded", "failed", "canceled"]) }),
  z7.object({ is: z7.literal("file"), title: z7.string().max(200), mediaType: z7.string().max(100).optional(), bytes: z7.number().int().nonnegative().optional() })
]);
var ObjectDeclaration = z7.object({
  kind: ObjectKind,
  is: UniversalKind,
  url: z7.string().url().max(300).refine((u) => u.startsWith("https://") && u.split("{id}").length === 2, "https template with exactly one {id}"),
  description: z7.string().max(200).optional()
});
var EventObjectData = z7.object({
  object: ObjectCard.optional(),
  links: z7.array(Link).max(MAX_LINKS).optional()
});
function objectUrl(urn, objects) {
  const p = parseUrn(urn);
  if (!p) return null;
  const decl = objects.find((o) => o.kind === p.kind);
  return decl ? decl.url.replace("{id}", encodeURIComponent(p.id)) : null;
}

// platform/packages/contracts/src/policy.ts
import { z as z8 } from "zod";
var POLICY_VERSION = 1;
var POLICY_EFFECTS = ["read", "write", "destructive", "external"];
var PolicyEffect = z8.enum(POLICY_EFFECTS);
var POLICY_ENVIRONMENTS = ["production", "staging", "development"];
var PolicyEnvironment = z8.enum(POLICY_ENVIRONMENTS);
var SENSITIVE_AREAS = ["auth", "billing", "secrets"];
var SensitiveArea = z8.enum(SENSITIVE_AREAS);
var POLICY_DECISIONS = ["allow", "deny", "require_approval"];
var PolicyDecisionKind = z8.enum(POLICY_DECISIONS);
var FLOOR_RULES = {
  /** Agents never write to production. */
  agentProductionWrite: "floor.agent_production_write",
  /** An irreversible action an agent asks for needs two other principals' sign-off. */
  irreversibleTwoAgents: "floor.irreversible_two_agents",
  /** A change to auth, billing or secrets needs a person's approval. */
  sensitiveHumanApproval: "floor.sensitive_human_approval"
};
var POLICY_REASON_CODES = [
  FLOOR_RULES.agentProductionWrite,
  FLOOR_RULES.irreversibleTwoAgents,
  FLOOR_RULES.sensitiveHumanApproval,
  /** The agent is paused, revoked or retired at the decision point (the kill switch, checked first). */
  "principal.inactive",
  /** The decision point does not know this agent in this org. */
  "principal.unknown",
  /** An org policy denied it. */
  "policy.denied",
  /** An org policy asks for approval. */
  "policy.requires_approval",
  /** Nothing restricts it. */
  "policy.allowed",
  /** The gateway could not get an answer in time, or got one it cannot read. Never sent by the decision point. */
  "policy.unavailable"
];
var PolicyReasonCode = z8.enum(POLICY_REASON_CODES);
var Sha256Ref = z8.string().regex(/^sha256:[0-9a-f]{64}$/);
var TraceId = z8.string().regex(/^(?!0{32})[0-9a-f]{32}$/);
var DelegationHop = z8.object({
  kind: z8.enum(["person", "agent", "client"]),
  id: z8.string().min(1).max(200)
});
var PolicyPrincipal = z8.object({
  kind: z8.enum(["person", "agent"]),
  /** The person's user id, or the agent's `agt_…` id. */
  id: z8.string().min(1).max(200),
  org: z8.object({ id: z8.string().min(1).max(200), slug: Slug }),
  /** The token's org role: owner, admin or member for a person, `agent` for an agent. */
  role: z8.enum([...MemberRole.options, AGENT_ROLE]),
  scopes: z8.array(z8.string().min(1).max(100)).max(100),
  /** The chain the token records: for a person through an MCP client, the client; for a delegated token, each `act` hop. */
  delegation: z8.array(DelegationHop).max(10)
});
var PolicyAction = z8.object({
  /** The app's manifest id. */
  app: Slug,
  /** The tool's name inside the app (not the federated `<app>_<tool>`). */
  tool: z8.string().regex(/^[A-Za-z0-9_.-]{1,128}$/),
  /** The record the call acts on, when the manifest names the argument that holds it. */
  target: ObjectUrn.optional(),
  effect: PolicyEffect,
  /** True for destructive and external effects, and for any tool the manifest marks irreversible. */
  irreversible: z8.boolean(),
  areas: z8.array(SensitiveArea).max(SENSITIVE_AREAS.length),
  environment: PolicyEnvironment.optional(),
  /** False when the manifest says nothing about the tool, so the gateway assumed the worst (see `UNDECLARED_TOOL`). */
  declared: z8.boolean(),
  /** SHA-256 of the canonical JSON of the arguments: what an approval is bound to. */
  argumentsHash: Sha256Ref
});
var PolicyContext = z8.object({
  traceId: TraceId,
  /** When the gateway asked, ISO 8601. */
  at: z8.string().datetime(),
  /**
   * The held call this request re-checks before it runs (ADR 0026), so the
   * decision point's receipt names the approval. It changes nothing about the
   * decision: an approved call runs only if the fresh decision allows it, or
   * asks for approvals the recorded votes already satisfy.
   */
  approval: z8.string().regex(/^apr_[0-9a-z]{26}$/).optional()
});
var PolicyRequest = z8.object({
  version: z8.literal(POLICY_VERSION),
  principal: PolicyPrincipal,
  action: PolicyAction,
  context: PolicyContext
});
var PolicyReason = z8.object({
  code: PolicyReasonCode,
  /** The org policy that decided it, when one did. */
  policy: z8.string().max(200).optional(),
  message: z8.string().max(500).optional()
});
var ApprovalObligation = z8.object({
  type: z8.literal("approval"),
  /** The rule that asked for it. */
  reason: PolicyReasonCode,
  /** How many distinct principals must approve. */
  count: z8.number().int().min(1).max(5),
  /** Who may approve. A person may always stand in for an agent; an agent never for a person. */
  approvers: z8.array(z8.enum(["person", "agent"])).min(1),
  /** A person approver must hold this role (owner counts as admin). */
  role: z8.literal("admin").optional(),
  /** Agent approvers must hold different roles from each other. */
  distinctRoles: z8.boolean(),
  excludeRequester: z8.literal(true),
  argumentsHash: Sha256Ref
});
var PolicyObligation = z8.discriminatedUnion("type", [ApprovalObligation]);
var PolicyDecision = z8.object({
  version: z8.literal(POLICY_VERSION),
  decision: PolicyDecisionKind,
  reasons: z8.array(PolicyReason).min(1).max(20),
  obligations: z8.array(PolicyObligation).max(10),
  /** The decision's audit record at the decision point. */
  receipt: z8.object({ id: z8.string().min(1).max(100), at: z8.string().datetime() }),
  traceId: TraceId,
  /** How long the gateway may reuse this answer for the identical request. Clamped by `POLICY_CACHE_CEILING_SECONDS`. */
  maxAgeSeconds: z8.number().int().min(0).max(60)
}).refine((d) => d.decision === "require_approval" === d.obligations.length > 0, "obligations come with require_approval, and only with it");
function isIrreversibleEffect(effect) {
  return effect === "destructive" || effect === "external";
}
function canonicalJson(value) {
  if (value === null || typeof value !== "object") {
    const s = JSON.stringify(value);
    return s === void 0 ? "null" : s;
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value).filter(([, v]) => v !== void 0 && typeof v !== "function" && typeof v !== "symbol").sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}
var ToolPolicyDeclaration = z8.object({
  name: z8.string().regex(/^[A-Za-z0-9_.-]{1,128}$/),
  effect: PolicyEffect,
  /** Mark a write that cannot be taken back (a merge to a protected branch, say). Destructive and external are always irreversible. */
  irreversible: z8.boolean().optional(),
  areas: z8.array(SensitiveArea).max(SENSITIVE_AREAS.length).optional(),
  /**
   * The environment the tool acts on: fixed, or read from one of its
   * arguments. An argument that is missing or holds another value counts as
   * production.
   */
  environment: z8.union([PolicyEnvironment, z8.object({ argument: z8.string().min(1).max(64) })]).optional(),
  /** The argument holding the URN of the record the tool acts on. */
  target: z8.object({ argument: z8.string().min(1).max(64) }).optional()
});
var PendingApproval = z8.object({
  status: z8.literal("pending_approval"),
  tool: z8.string(),
  reasons: z8.array(PolicyReason).min(1),
  obligations: z8.array(PolicyObligation).min(1),
  argumentsHash: Sha256Ref,
  receipt: z8.object({ id: z8.string(), at: z8.string() }),
  traceId: TraceId,
  /**
   * The held call (ADR 0026): its handle, where to follow it, and when it
   * lapses. Absent when the call could not be held (its arguments are over
   * `MAX_HELD_ARGUMENTS_BYTES`); then nothing waits and the caller asks again
   * some other way.
   */
  approval: z8.object({ id: z8.string(), url: z8.string().url(), expiresAt: z8.string().datetime() }).optional()
});

// platform/packages/contracts/src/manifest.ts
var HttpsUrl = z9.string().url().refine((u) => new URL(u).protocol === "https:", "must be https");
var LoopbackRedirectUri = z9.string().url().refine((u) => {
  const url = new URL(u);
  return url.protocol === "http:" && (url.hostname === "127.0.0.1" || url.hostname === "[::1]") && !url.port && !url.hash && !url.username;
}, "must be http://127.0.0.1/<path> or http://[::1]/<path>, without a port");
var AppManifest = z9.object({
  $schema: z9.string().optional(),
  manifestVersion: z9.literal(1),
  id: Slug,
  name: z9.string().min(1).max(60),
  description: z9.string().min(1).max(280),
  homepage: HttpsUrl,
  publisher: z9.object({
    name: z9.string().min(1).max(100),
    url: HttpsUrl,
    /** first-party apps are published by Admetos itself */
    firstParty: z9.boolean().default(false)
  }),
  auth: z9.object({
    redirectUris: z9.array(HttpsUrl).min(1).max(10),
    postLogoutRedirectUris: z9.array(HttpsUrl).max(10).default([]),
    backchannelLogoutUri: HttpsUrl.optional(),
    scopes: z9.array(Scope).min(1).refine((s) => s.includes("openid"), "openid is required"),
    /**
     * A public client for the app's CLI, desktop app or agents: PKCE with
     * loopback redirects, and the device authorization grant (RFC 8628) for
     * anything that cannot receive a redirect. Same scopes and audience.
     */
    native: z9.object({ redirectUris: z9.array(LoopbackRedirectUri).min(1).max(10) }).optional(),
    /**
     * Agent tokens this app accepts (ADR 0011): the scopes an agent Govern
     * verified may hold here, from `scopes` and never a person's. Absent: the
     * app accepts no agent tokens, and Accounts mints none for it.
     */
    agents: z9.object({ scopes: z9.array(Scope).min(1) }).optional()
  }),
  events: z9.object({
    publishes: z9.array(z9.object({ type: z9.string().regex(EVENT_TYPE_PATTERN), description: z9.string().max(200).optional(), schema: HttpsUrl.optional() })).max(200).default([]),
    subscribes: z9.array(z9.object({ filter: TypeFilter, endpoint: HttpsUrl })).max(50).default([])
  }).default({ publishes: [], subscribes: [] }),
  /**
   * The app's Streamable HTTP MCP endpoint. The org's gateway (ADR 0012)
   * federates its tools under `<id>_<tool>`, calling it with an Admetos access
   * token for this app's audience: a person's, or an agent's when the app
   * declares `auth.agents`.
   */
  mcp: z9.object({
    url: HttpsUrl,
    /**
     * What each tool does, for the policy plane (ADR 0025): its effect, the
     * areas it touches, the environment and record it acts on. The gateway
     * trusts this and never the caller. A tool left out is treated as
     * destructive and irreversible, so an agent cannot call it without sign-off.
     */
    tools: z9.array(ToolPolicyDeclaration).max(500).default([])
  }).optional(),
  /**
   * The app's nouns in the shared model (objects.ts): each kind it owns, the
   * universal kind it is, and where a person opens one. Declaring a kind is
   * what lets every other app link to, show and open this app's records.
   */
  objects: z9.array(ObjectDeclaration).max(50).default([]).refine((o) => new Set(o.map((d) => d.kind)).size === o.length, "each kind once"),
  /** Universal links: URLs this app can open in place, ecosystem-wide. */
  links: z9.array(z9.object({ pattern: z9.string().max(200), description: z9.string().max(200).optional() })).max(50).default([]),
  onboarding: z9.object({ intentUrl: HttpsUrl }).optional(),
  categories: z9.array(z9.string().max(40)).max(5).default([])
});
var RESERVED_APP_IDS = ["accounts", "admetos", "agents", "billing", "console", "edge", "events", "mcp"];
function isReservedAppId(id, firstParty) {
  if ((id === MCP_GATEWAY_APP || id === BILLING_APP || id === AGENT_LAYER_APP) && firstParty) return false;
  return RESERVED_APP_IDS.includes(id);
}
function manifestProblems(m) {
  const problems = [];
  if (isReservedAppId(m.id, m.publisher.firstParty)) problems.push(`id: ${m.id} is reserved for the platform`);
  for (const p of m.events.publishes) {
    if (!p.type.startsWith(`com.admetos.${m.id}.`)) problems.push(`publishes ${p.type} outside com.admetos.${m.id}.*`);
  }
  if (m.events.publishes.length && !m.auth.scopes.includes("events:publish")) problems.push("publishes events without events:publish scope");
  if (m.events.subscribes.length && !m.auth.scopes.includes("events:subscribe")) problems.push("subscribes to events without events:subscribe scope");
  for (const s of m.auth.agents?.scopes ?? []) {
    if (PERSON_SCOPES.includes(s)) problems.push(`agents.scopes: ${s} belongs to a person`);
    else if (!m.auth.scopes.includes(s)) problems.push(`agents.scopes: ${s} is not in auth.scopes`);
  }
  if (m.mcp && !m.auth.scopes.some((s) => !PERSON_SCOPES.includes(s))) {
    problems.push("mcp needs a scope an installation can grant; the gateway's token would carry none");
  }
  const toolNames = (m.mcp?.tools ?? []).map((t) => t.name);
  if (new Set(toolNames).size !== toolNames.length) problems.push("mcp.tools: each tool once");
  const hosts = new Set([m.homepage, ...m.auth.redirectUris].map((u) => new URL(u).host));
  for (const o of m.objects) {
    if (!hosts.has(new URL(o.url.replace("{id}", "x")).host)) problems.push(`objects.${o.kind}: url host is not the homepage or a redirect host`);
  }
  if (m.auth.backchannelLogoutUri) {
    const host = new URL(m.auth.backchannelLogoutUri).host;
    if (!m.auth.redirectUris.some((u) => new URL(u).host === host)) problems.push("backchannelLogoutUri host matches no redirect URI host");
  }
  return problems;
}

// platform/packages/contracts/src/approvals.ts
import { z as z10 } from "zod";
var HELD_CALL_TTL_SECONDS = 24 * 60 * 60;
var MAX_HELD_ARGUMENTS_BYTES = 64 * 1024;
var MAX_HELD_RESULT_BYTES = 256 * 1024;
var ApprovalHandle = z10.string().regex(/^apr_[0-9a-z]{26}$/);
var ApprovalVote = z10.object({
  principal: z10.object({
    kind: z10.enum(["person", "agent"]),
    id: z10.string().min(1).max(200),
    /** A person's org role (owner, admin, member); an agent's role at Govern. */
    role: z10.string().min(1).max(64)
  }),
  decision: z10.enum(["approve", "deny"]),
  at: z10.string().datetime()
});
var APPROVAL_STATUSES = ["pending", "approved", "denied", "expired", "executed", "failed", "refused"];
var ApprovalStatus = z10.enum(APPROVAL_STATUSES);
var ApprovalOpen = z10.object({
  handle: ApprovalHandle,
  request: PolicyRequest,
  obligations: z10.array(ApprovalObligation).min(1).max(10),
  receipt: z10.object({ id: z10.string().min(1).max(100), at: z10.string().datetime() }),
  expiresAt: z10.string().datetime()
});
var ApprovalState = z10.object({
  handle: ApprovalHandle,
  orgId: z10.string().min(1).max(200),
  status: ApprovalStatus,
  obligations: z10.array(ApprovalObligation).min(1).max(10),
  argumentsHash: Sha256Ref,
  votes: z10.array(ApprovalVote).max(50),
  expiresAt: z10.string().datetime(),
  decidedAt: z10.string().datetime().optional()
});
var ApprovalOutcome = z10.object({
  outcome: z10.enum(["executed", "failed", "refused"]),
  /** For `refused`: why the re-check would not run it. */
  reason: z10.string().max(64).optional(),
  resultHash: Sha256Ref.optional(),
  /** The decision point's receipt for the re-check at run time. */
  receipt: z10.object({ id: z10.string().min(1).max(100), at: z10.string().datetime() }).optional(),
  traceId: TraceId
});

// platform/packages/sdk/src/auth.ts
import { createRemoteJWKSet, jwtVerify } from "jose";
function appAudience(appId) {
  return `urn:admetos:app:${appId}`;
}

// platform/packages/sdk/src/events.ts
var B32 = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
function eventId(now2 = Date.now()) {
  let ts = "";
  let t = now2;
  for (let i = 0; i < 10; i++) {
    ts = B32[t % 32] + ts;
    t = Math.floor(t / 32);
  }
  const rand = crypto.getRandomValues(new Uint8Array(16));
  let r = "";
  for (let i = 0; i < 16; i++) r += B32[rand[i] % 32];
  return ts + r;
}
function activeTraceparent() {
  const read = globalThis[/* @__PURE__ */ Symbol.for("@admetos/sdk/trace.currentTraceparent")];
  return typeof read === "function" ? read() : void 0;
}
function createEvent(input) {
  if (input.data !== void 0 && dataBytes(input.data) > MAX_INLINE_DATA_BYTES) {
    throw new Error(`event data exceeds ${MAX_INLINE_DATA_BYTES} bytes; store it and send dataref`);
  }
  const traceparent = input.traceparent ?? activeTraceparent();
  return EventEnvelope.parse({
    specversion: "1.0",
    id: input.id ?? eventId(),
    time: input.time ?? (/* @__PURE__ */ new Date()).toISOString(),
    ...input,
    ...traceparent ? { traceparent } : {}
  });
}

// platform/packages/sdk/src/webhooks.ts
var enc = new TextEncoder();
async function hmacHex(secret, message) {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(message)));
  return [...sig].map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function signWebhook(secret, rawBody, nowSeconds = Math.floor(Date.now() / 1e3)) {
  return `t=${nowSeconds},v1=${await hmacHex(secret, `${nowSeconds}.${rawBody}`)}`;
}

// platform/packages/sdk/src/manifest.ts
function checkManifest(input) {
  const parsed = AppManifest.safeParse(input);
  if (!parsed.success) {
    return { ok: false, problems: parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`) };
  }
  const problems = manifestProblems(parsed.data);
  return problems.length ? { ok: false, problems } : { ok: true, manifest: parsed.data };
}

// platform/packages/conformance/src/issuer.ts
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from "jose";
var TEST_AGENT = { id: "agt_test0001", name: "Test Agent" };
var TEST_ORG = { id: "org_test0001", slug: "test-org", name: "Test Org", role: "admin" };
async function mockIssuer(issuer = ADMETOS_ISSUER) {
  const { privateKey, publicKey } = await generateKeyPair("ES256", { extractable: true });
  const jwk = { ...await exportJWK(publicKey), kid: "conformance", alg: "ES256", use: "sig" };
  const publicJwks = { keys: [jwk] };
  return {
    issuer,
    publicJwks,
    jwks: createLocalJWKSet(publicJwks),
    async accessToken(o) {
      const payload = {
        client_id: o.clientId ?? o.audience,
        scope: o.scope ?? "openid profile email"
      };
      if (o.org !== null) payload.org = o.org ?? TEST_ORG;
      if (o.act) payload.act = o.act;
      return new SignJWT(payload).setProtectedHeader({ alg: "ES256", kid: "conformance", typ: o.typ ?? "at+jwt" }).setIssuer(o.issuer ?? issuer).setSubject(o.sub ?? "usr_test0001").setAudience(o.audience).setJti(crypto.randomUUID()).setIssuedAt().setExpirationTime(o.expiresIn ?? "5m").sign(privateKey);
    },
    async agentToken(o) {
      const agent = o.agent ?? TEST_AGENT;
      return new SignJWT({ client_id: "govern", app: "govern", scope: o.scope ?? "org:read", org: { ...TEST_ORG, role: AGENT_ROLE }, agent }).setProtectedHeader({ alg: "ES256", kid: "conformance", typ: "at+jwt" }).setIssuer(issuer).setSubject(agentSubject(agent.id)).setAudience(o.audience).setJti(crypto.randomUUID()).setIssuedAt().setExpirationTime(o.expiresIn ?? "5m").sign(privateKey);
    },
    async logoutToken(o) {
      return new SignJWT({ events: { "http://schemas.openid.net/event/backchannel-logout": {} }, ...o.sid ? { sid: o.sid } : {} }).setProtectedHeader({ alg: "ES256", kid: "conformance", typ: "logout+jwt" }).setIssuer(issuer).setAudience(o.audience).setJti(crypto.randomUUID()).setIssuedAt().setSubject(o.sub ?? "usr_test0001").sign(privateKey);
    }
  };
}

// platform/packages/conformance/src/check.ts
function parseTraceparent(value) {
  const m = /^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/.exec(value ?? "");
  if (!m || /^0+$/.test(m[1]) || /^0+$/.test(m[2])) return null;
  return { traceId: m[1], spanId: m[2] };
}
var DELIVERY_TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736";
var PUBLISHER_SPAN_ID = "00f067aa0ba902b7";
var DELIVERY_SPAN_ID = "53995c3f42cd8ad8";
var ENVELOPE_TRACEPARENT = `00-${DELIVERY_TRACE_ID}-${PUBLISHER_SPAN_ID}-01`;
var DELIVERY_TRACEPARENT = `00-${DELIVERY_TRACE_ID}-${DELIVERY_SPAN_ID}-01`;
var SIGNATURE_WINDOW_SECONDS = 300;
async function secretFor(app, event) {
  const s = app.webhookSecret;
  if (typeof s === "string") return s;
  if (typeof s !== "function") throw new Error("no webhookSecret adapter was supplied");
  const e = EventEnvelope.parse(event);
  const secret = await s(e) ?? (e.orgid !== TEST_ORG.id ? await s({ ...e, orgid: TEST_ORG.id }) : void 0);
  if (typeof secret !== "string" || !secret) throw new Error(`webhookSecret gave no secret for a ${e.type} delivery in ${e.orgid}: subscribe to it first, as the app does`);
  return secret;
}
function signatureEvent(app, m) {
  const type = typeof app.webhookSecret === "function" && m.events.subscribes.length ? concreteType(m.events.subscribes[0].filter) : "com.admetos.conformance.task.created";
  const source = `adm://${type.split(".")[2]}`;
  return EventEnvelope.parse(createEvent({ source, type, orgid: TEST_ORG.id, actortype: "system", actorid: "conformance", data: { task: "t1" } }));
}
function concreteType(filter) {
  if (EVENT_TYPE_PATTERN.test(filter)) return filter;
  const parts = filter.replace(/\.\*$/, "").split(".");
  const fill = ["com", "admetos", "conformance", "conformance", "conformance_probe"];
  const type = [...parts, ...fill.slice(parts.length)].join(".");
  return EVENT_TYPE_PATTERN.test(type) ? type : "com.admetos.conformance.task.created";
}
async function delivery(secret, event, opts = {}) {
  const body = JSON.stringify(event);
  return {
    body,
    headers: {
      "admetos-signature": await signWebhook(secret, body, opts.at ?? Math.floor(Date.now() / 1e3)),
      "content-type": "application/json",
      traceparent: DELIVERY_TRACEPARENT
    }
  };
}
async function hmacHex2(secret, message) {
  const enc2 = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc2.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return [...new Uint8Array(await crypto.subtle.sign("HMAC", key, enc2.encode(message)))].map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function deliver(app, event, opts = {}) {
  const d = await delivery(await secretFor(app, event), event, opts);
  return app.receiveWebhook(d.body, d.headers);
}
var is2xx = (status) => status >= 200 && status < 300;
var sameState = (a, b) => canonicalJson(a) === canonicalJson(b);
async function domainState(app) {
  const snapshot = await app.snapshot();
  if (!app.bookkeeping?.length) return snapshot;
  if (snapshot === null || typeof snapshot !== "object" || Array.isArray(snapshot)) throw new Error("bookkeeping names keys of the snapshot, so snapshot must resolve to an object");
  return Object.fromEntries(Object.entries(snapshot).filter(([k]) => !app.bookkeeping.includes(k)));
}
function envelopeOf(input, what) {
  const parsed = EventEnvelope.safeParse(input);
  if (parsed.success) return parsed.data;
  return `${what} is not an event envelope: ${parsed.error.issues.map((i) => `${i.path.join(".") || "(envelope)"} ${i.message}`).join(", ")}`;
}
var subscribesTo = (m, type) => m.events.subscribes.some((s) => matchesFilter(s.filter, type));
var installableScopes = (m) => m.auth.scopes.filter((s) => !PERSON_SCOPES.includes(s));

// platform/packages/conformance/src/inbound.ts
var now = () => Math.floor(Date.now() / 1e3);
var OTHER_ORG_ID = "org_conformance_other";
function accountsEvent(type, envelopeOrg, userId, data) {
  return createEvent({ source: "adm://accounts", type, subject: accountsUrn("person", userId), orgid: envelopeOrg, actortype: "system", actorid: "accounts", data });
}
var removed = (envelopeOrg, dataOrg, userId, role, reason = "removed") => accountsEvent(ACCOUNTS_EVENT_TYPES.memberRemoved, envelopeOrg, userId, { org: dataOrg, memberId: `mem_${userId}`, userId, role, reason, by: reason === "left" ? userId : "usr_conformance_admin" });
var roleChanged = (envelopeOrg, dataOrg, userId, role, previousRole) => accountsEvent(ACCOUNTS_EVENT_TYPES.memberRoleChanged, envelopeOrg, userId, { org: dataOrg, memberId: `mem_${userId}`, userId, role, previousRole, by: "usr_conformance_admin" });
var erased = (envelopeOrg, dataOrg, userId) => accountsEvent(ACCOUNTS_EVENT_TYPES.personErased, envelopeOrg, userId, { org: dataOrg, userId, by: userId });
async function deliverOk(app, event, what) {
  const status = await deliver(app, event);
  return is2xx(status) ? null : `${what} got ${status}; the bus would retry it and then dead-letter it`;
}
var PEOPLE = {
  removed: ["Wilhelmina", "Ashcombe"],
  demoted: ["Bartholomew", "Fenwicke"],
  erased: ["Ysolde", "Brackenridge"],
  crossorg: ["Peregrine", "Holloway"]
};
var person = (key) => {
  const [givenName, familyName] = PEOPLE[key];
  return { name: `${givenName} ${familyName}`, givenName, familyName, email: `${givenName}.${familyName}@conformance.invalid`.toLowerCase() };
};
var nameParts = (name) => name.split(/\s+/).filter((p) => p.length >= 3);
var needsLifecycle = (type) => ({
  notFor: (m) => subscribesTo(m, type) ? null : `the manifest does not subscribe to ${type}`,
  required: (m) => subscribesTo(m, type) ? `subscribes to ${type}` : null
});
var LIFECYCLE = [ACCOUNTS_EVENT_TYPES.memberRemoved, ACCOUNTS_EVENT_TYPES.memberRoleChanged, ACCOUNTS_EVENT_TYPES.personErased];
var INBOUND_CHECKS = [
  {
    // A wrong secret, a malformed header and a header without its timestamp all fail verification.
    id: "webhook.bad-signature-refused",
    needs: ["receiveWebhook", "webhookSecret"],
    async run(app, _iss, _appId, m) {
      const event = signatureEvent(app, m);
      const body = JSON.stringify(event);
      const t = now();
      const headers = [
        await signWebhook("whsec_conformance_not_the_secret", body, t),
        "t=yesterday,v1=deadbeef",
        `v1=${await hmacHex2(await secretFor(app, event), `${t}.${body}`)}`
      ];
      const problems = [];
      for (const [i, h] of headers.entries()) {
        const status = await app.receiveWebhook(body, { "admetos-signature": h, "content-type": "application/json" });
        if (status < 400) problems.push(`${["wrong secret", "malformed header", "no timestamp"][i]} got ${status}`);
      }
      return problems.length ? problems.join("; ") : null;
    }
  },
  {
    // A delivery captured and sent again after the window closes, or one dated ahead of it, is a replay.
    id: "webhook.replay-outside-window-refused",
    needs: ["receiveWebhook", "webhookSecret"],
    async run(app, _iss, _appId, m) {
      const problems = [];
      for (const [label, offset] of [["signed 10 minutes ago", -600], ["signed 10 minutes ahead", 600]]) {
        const status = await deliver(app, signatureEvent(app, m), { at: now() + offset });
        if (status < 400) problems.push(`${label} got ${status} (the window is ${SIGNATURE_WINDOW_SECONDS} s)`);
      }
      return problems.length ? problems.join("; ") : null;
    }
  },
  {
    // Delivery is at least once: the same (org, event id) again, freshly signed, is acknowledged and changes nothing,
    // even after a person in the app changed what the first delivery did (undoInbound).
    id: "webhook.redelivery-idempotent",
    needs: ["receiveWebhook", "webhookSecret", "inboundEvent", "snapshot"],
    async run(app, _iss, _appId, m) {
      const e = envelopeOf(await app.inboundEvent(), "inboundEvent");
      if (typeof e === "string") return e;
      if (!subscribesTo(m, e.type)) return `inboundEvent type ${e.type} is not in events.subscribes`;
      const before = await domainState(app);
      const first = await deliver(app, e);
      if (!is2xx(first)) return `first delivery got ${first}`;
      let after = await domainState(app);
      if (sameState(before, after)) return `the first delivery changed nothing${app.bookkeeping?.length ? " outside bookkeeping" : ""}, so a redelivery cannot be told apart: inboundEvent must return an event the app acts on`;
      if (app.undoInbound) {
        await app.undoInbound(e);
        const undone = await domainState(app);
        if (sameState(after, undone)) return "undoInbound changed nothing, so a redelivery that applies the event again cannot show";
        after = undone;
      }
      const again = await deliver(app, e, { at: now() - 30 });
      if (!is2xx(again)) return `redelivery got ${again}; acknowledge a duplicate so the bus stops retrying it`;
      if (sameState(after, await domainState(app))) return null;
      return app.undoInbound ? `redelivery of (${e.orgid}, ${e.id}) applied the event again over the change undoInbound made; record each (org, event id) and skip a repeat` : `redelivery of (${e.orgid}, ${e.id}) changed the app's state`;
    }
  },
  {
    // With ordering declared, the same events for one record, numbered by subjectseq as the bus numbers them,
    // delivered out of order (and one twice) end in the same state.
    id: "webhook.out-of-order-converges",
    needs: ["receiveWebhook", "webhookSecret", "ordering"],
    async run(app, _iss, _appId, m) {
      const runs = [];
      for (const key of ["conformance-a", "conformance-b"]) {
        const raw = await app.ordering.events(key);
        const events = [];
        for (const [i, r] of raw.entries()) {
          const e = envelopeOf(r, `ordering.events("${key}")[${i}]`);
          if (typeof e === "string") return e;
          if (!subscribesTo(m, e.type)) return `${e.type} is not in events.subscribes`;
          events.push({ ...e, subjectseq: i + 1 });
        }
        if (events.length < 3) return `ordering.events("${key}") returned ${events.length} events; give at least three for one record`;
        if (!events[0].subject || events.some((e) => e.subject !== events[0].subject)) return `ordering.events("${key}") must name one record in every event's subject`;
        runs.push(events);
      }
      const [a, b] = runs;
      const subjectA = a[0].subject;
      const subjectB = b[0].subject;
      if (subjectA === subjectB) return "ordering.events must give a different record for each key";
      if (a.length !== b.length) return "ordering.events must give the same sequence for each key";
      if (new Set([...a, ...b].map((e) => e.id)).size !== a.length * 2) return "ordering.events must give every event its own id";
      const before = await app.ordering.state(subjectA);
      const fail = await deliverAll(app, a);
      if (fail) return `in order: ${fail}`;
      const stateA = await app.ordering.state(subjectA);
      if (sameState(before, stateA)) return "delivering the events in order changed nothing for the record";
      const shuffled = [b[0], ...b.slice(1).reverse(), b[1]];
      const failB = await deliverAll(app, shuffled);
      if (failB) return `out of order: ${failB}`;
      const stateB = await app.ordering.state(subjectB);
      const want = canonicalJson(stateA);
      const got = canonicalJson(stateB).replaceAll(subjectB, subjectA).replaceAll("conformance-b", "conformance-a");
      return want === got ? null : `out of order the record ended as ${got}, in order as ${want}`;
    }
  },
  {
    id: "lifecycle.member-removed-ends-access",
    needs: ["receiveWebhook", "webhookSecret", "members"],
    ...needsLifecycle(ACCOUNTS_EVENT_TYPES.memberRemoved),
    async run(app) {
      const userId = "usr_conformance_removed";
      await app.members.seed({ org: TEST_ORG.id, userId, role: "member", ...person("removed") });
      if (await app.members.role(TEST_ORG.id, userId) !== "member") return "members.seed did not make the person a member, so removal cannot be checked";
      const problem = await deliverOk(app, removed(TEST_ORG.id, TEST_ORG.id, userId, "member"), "member.removed");
      if (problem) return problem;
      const role = await app.members.role(TEST_ORG.id, userId);
      return role === null ? null : `after member.removed the person still holds ${role}`;
    }
  },
  {
    // A role change sets exactly the role Accounts names, and never creates a membership the app does not hold.
    id: "lifecycle.role-change-never-widens",
    needs: ["receiveWebhook", "webhookSecret", "members"],
    ...needsLifecycle(ACCOUNTS_EVENT_TYPES.memberRoleChanged),
    async run(app) {
      const userId = "usr_conformance_demoted";
      await app.members.seed({ org: TEST_ORG.id, userId, role: "admin", ...person("demoted") });
      const problems = [];
      const p1 = await deliverOk(app, roleChanged(TEST_ORG.id, TEST_ORG.id, userId, "member", "admin"), "member.role_changed");
      if (p1) return p1;
      const demoted = await app.members.role(TEST_ORG.id, userId);
      if (demoted !== "member") problems.push(`admin demoted to member holds ${demoted}`);
      const stranger = "usr_conformance_stranger";
      await deliver(app, roleChanged(TEST_ORG.id, TEST_ORG.id, stranger, "owner", "member"));
      const granted = await app.members.role(TEST_ORG.id, stranger);
      if (granted !== null) problems.push(`a role change for a person the app never held made them ${granted}`);
      return problems.length ? problems.join("; ") : null;
    }
  },
  {
    // The person's name, each part of it and their address are gone from everything the app holds; the work they did stays.
    id: "lifecycle.person-erased-replaces-names",
    needs: ["receiveWebhook", "webhookSecret", "members", "snapshot"],
    ...needsLifecycle(ACCOUNTS_EVENT_TYPES.personErased),
    async run(app, _iss, _appId, m) {
      const userId = "usr_conformance_erased";
      const who = person("erased");
      await app.members.seed({ org: TEST_ORG.id, userId, role: "member", ...who });
      const names = [who.name, ...nameParts(who.name)];
      const found = (s, xs, without = "") => {
        const text = JSON.stringify(s ?? null).toLowerCase().replaceAll(without, "");
        return xs.filter((x) => text.includes(x.toLowerCase()));
      };
      if (!found(await app.snapshot(), names, who.email).length) return `the snapshot does not show the seeded person's name (${who.name}, or ${who.givenName} or ${who.familyName} alone), so erasure cannot be checked: members.seed must store the name as sign-in does`;
      const work = await app.members.workRecords(TEST_ORG.id);
      if (work < 1) return "members.seed must give the person one work record, so its survival can be checked";
      if (subscribesTo(m, ACCOUNTS_EVENT_TYPES.memberRemoved)) {
        const p2 = await deliverOk(app, removed(TEST_ORG.id, TEST_ORG.id, userId, "member", "left"), "member.removed");
        if (p2) return p2;
      }
      const p = await deliverOk(app, erased(TEST_ORG.id, TEST_ORG.id, userId), "person.erased");
      if (p) return p;
      const problems = [];
      const left = found(await app.snapshot(), [...names, who.email]);
      if (left.length) problems.push(`still holds ${left.join(" and ")}`);
      const kept = await app.members.workRecords(TEST_ORG.id);
      if (kept < work) problems.push(`work records went from ${work} to ${kept}; erasure replaces names and keeps the work`);
      const role = await app.members.role(TEST_ORG.id, userId);
      if (role !== null) problems.push(`the erased person still holds ${role}`);
      return problems.length ? problems.join("; ") : null;
    }
  },
  {
    // A lifecycle payload whose data.org is not the envelope's org is ignored, whichever of the two is the app's.
    id: "lifecycle.cross-org-ignored",
    needs: ["receiveWebhook", "webhookSecret", "members", "snapshot"],
    notFor: (m) => LIFECYCLE.some((t) => subscribesTo(m, t)) ? null : "the manifest subscribes to no Accounts lifecycle event",
    required: (m) => LIFECYCLE.some((t) => subscribesTo(m, t)) ? "subscribes to Accounts lifecycle events" : null,
    async run(app, _iss, _appId, m) {
      const userId = "usr_conformance_crossorg";
      await app.members.seed({ org: TEST_ORG.id, userId, role: "admin", ...person("crossorg") });
      const before = await domainState(app);
      const variants = [
        [TEST_ORG.id, OTHER_ORG_ID],
        [OTHER_ORG_ID, TEST_ORG.id]
      ];
      for (const [envelopeOrg, dataOrg] of variants) {
        if (subscribesTo(m, ACCOUNTS_EVENT_TYPES.memberRemoved)) await deliver(app, removed(envelopeOrg, dataOrg, userId, "admin"));
        if (subscribesTo(m, ACCOUNTS_EVENT_TYPES.memberRoleChanged)) await deliver(app, roleChanged(envelopeOrg, dataOrg, userId, "member", "admin"));
        if (subscribesTo(m, ACCOUNTS_EVENT_TYPES.personErased)) await deliver(app, erased(envelopeOrg, dataOrg, userId));
      }
      const problems = [];
      const role = await app.members.role(TEST_ORG.id, userId);
      if (role !== "admin") problems.push(`the person's role became ${role}`);
      if (!sameState(before, await domainState(app))) problems.push(`the app's state changed${app.bookkeeping?.length ? ` outside bookkeeping (${app.bookkeeping.join(", ")})` : ""}`);
      return problems.length ? `a payload for another workspace was applied: ${problems.join("; ")}` : null;
    }
  }
];
async function deliverAll(app, events) {
  const queue = events.map((e) => ({ e, tries: 0 }));
  while (queue.length) {
    const next = queue.shift();
    const status = await deliver(app, next.e);
    if (is2xx(status)) continue;
    if (++next.tries >= 5) return `${next.e.type} (subjectseq ${next.e.subjectseq}) got ${status} five times`;
    queue.push(next);
  }
  return null;
}

// platform/packages/conformance/src/bus.ts
var FAKE_TOKEN_TTL_SECONDS = 300;
var b64url = (s) => btoa(s).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
function recordingBus(opts) {
  const eventsUrl = opts.eventsUrl ?? "https://events.conformance.invalid";
  const granted = opts.scopes ?? ["events:publish", "events:subscribe"];
  const tokens = [];
  const subscriptions = [];
  const secrets = {};
  const requests = [];
  const sent = [];
  const stored = [];
  const refusals = [];
  const keys = /* @__PURE__ */ new Map();
  let failing = 0;
  let attempts = 0;
  let created = 0;
  const publish = (body, request) => {
    const attempt = attempts++;
    let parsed;
    try {
      parsed = JSON.parse(body);
    } catch {
      refusals.push("body is not JSON");
      return { status: 400, json: { error: "invalid json" } };
    }
    const batch = parsed.events;
    if (!Array.isArray(batch) || batch.length === 0) {
      refusals.push("body has no events array");
      return { status: 400, json: { error: "events required" } };
    }
    if (failing > 0) {
      failing--;
      for (const event of batch) sent.push({ attempt, status: 503, event, request });
      return { status: 503, json: { error: "unavailable" } };
    }
    const problems = [];
    const events = [];
    batch.forEach((input, i) => {
      const e = EventEnvelope.safeParse(input);
      if (!e.success) return problems.push(`events[${i}]: ${e.error.issues.map((x) => `${x.path.join(".")} ${x.message}`).join(", ")}`);
      if (appFromSource(e.data.source) !== opts.app || appFromType(e.data.type) !== opts.app) return problems.push(`events[${i}]: ${opts.app} may not publish ${e.data.type} from ${e.data.source}`);
      events.push(e.data);
    });
    if (problems.length) {
      refusals.push(...problems);
      for (const event of batch) sent.push({ attempt, status: 400, event, request });
      return { status: 400, json: { error: problems.join("; ") } };
    }
    const accepted = [];
    const deduplicated = {};
    for (const e of events) {
      sent.push({ attempt, status: 200, event: e, request });
      const key = `${e.orgid}\0${e.idempotencykey ? `k:${e.idempotencykey}` : `i:${e.id}`}`;
      const first = keys.get(key);
      if (first) {
        accepted.push(first);
        if (first !== e.id) deduplicated[e.id] = first;
        continue;
      }
      keys.set(key, e.id);
      stored.push(e);
      accepted.push(e.id);
    }
    return { status: 200, json: { accepted, deduplicated } };
  };
  const token = (body, headers) => {
    const form = new URLSearchParams(body);
    const basic = /^basic\s+(.+)$/i.exec(headers.authorization ?? "");
    const clientId = basic ? decodeURIComponent(atob(basic[1]).split(":")[0] ?? "") : form.get("client_id") ?? "";
    if (!clientId) return { status: 401, json: { error: "invalid_client" } };
    const grantType = form.get("grant_type") ?? "";
    if (grantType !== "client_credentials" && grantType !== "refresh_token") return { status: 400, json: { error: "unsupported_grant_type" } };
    if (grantType === "refresh_token" && !form.get("refresh_token")) return { status: 400, json: { error: "invalid_request" } };
    const org = form.get("org");
    if (grantType === "client_credentials" && !org) return { status: 400, json: { error: "invalid_request", error_description: "org is required" } };
    const resource = form.get("resource") ?? appAudience(opts.app);
    const asked = form.get("scope")?.split(/\s+/).filter(Boolean);
    const scope = (asked ? granted.filter((s) => asked.includes(s)) : granted).join(" ");
    if (!scope) return { status: 400, json: { error: "invalid_scope" } };
    const iat = Math.floor(Date.now() / 1e3);
    const claims = { iss: opts.issuer ?? ADMETOS_ISSUER, sub: clientId, aud: resource, client_id: clientId, app: opts.app, scope, iat, exp: iat + FAKE_TOKEN_TTL_SECONDS, jti: crypto.randomUUID(), ...org ? { org: { id: org, slug: org, name: org, role: "app" } } : {} };
    const accessToken = `${b64url(JSON.stringify({ alg: "ES256", typ: "at+jwt", kid: "conformance-bus" }))}.${b64url(JSON.stringify(claims))}.${b64url("not-signed")}`;
    tokens.push({ grantType, clientId, org, resource, scope, accessToken });
    return {
      status: 200,
      json: {
        access_token: accessToken,
        token_type: "Bearer",
        expires_in: FAKE_TOKEN_TTL_SECONDS,
        scope,
        ...grantType === "refresh_token" ? { refresh_token: `rt_conformance_${crypto.randomUUID()}` } : {}
      }
    };
  };
  const subscriptionsApi = (method, id, body, headers) => {
    if (id === void 0 && method === "GET")
      return { status: 200, json: { subscriptions: subscriptions.map((s) => ({ id: s.id, filter: s.filter, endpoint: s.endpoint, createdAt: s.createdAt, status: "active", disabledAt: null, disabledReason: null })) } };
    if (id === void 0 && method === "POST") {
      let input;
      try {
        input = JSON.parse(body);
      } catch {
        return { status: 400, json: { error: "body must be {filter, endpoint}" } };
      }
      if (typeof input.filter !== "string" || !input.filter || typeof input.endpoint !== "string" || !/^https:\/\//.test(input.endpoint)) return { status: 400, json: { error: "body must be {filter, endpoint}" } };
      const sub = { id: `sub_conformance${++created}`, filter: input.filter, endpoint: input.endpoint, createdAt: Date.now() };
      const secret = `whsec_conformance_${crypto.randomUUID().replaceAll("-", "")}`;
      subscriptions.push({ ...sub, org: bearerOrg(headers.authorization) });
      secrets[sub.id] = secret;
      return { status: 201, json: { ...sub, secret } };
    }
    if (id !== void 0 && method === "DELETE") {
      const i = subscriptions.findIndex((s) => s.id === id);
      if (i === -1) return { status: 404, json: { error: "not found" } };
      subscriptions.splice(i, 1);
      return { status: 204 };
    }
    return { status: 405, json: { error: "method not allowed" } };
  };
  const isTokenEndpoint = (url) => url.pathname === "/oauth2/token" && (opts.issuer === void 0 || url.origin === new URL(opts.issuer).origin);
  const fakeFetch = async (input, init) => {
    const req = new Request(input, init);
    const body = req.method === "GET" || req.method === "HEAD" ? "" : await req.text();
    const headers = {};
    req.headers.forEach((v, k) => headers[k] = v);
    const request = requests.push({ url: req.url, method: req.method, headers, body }) - 1;
    const url = new URL(req.url);
    if (req.method === "POST" && req.url === `${eventsUrl}/v1/events`) {
      const { status, json } = publish(body, request);
      return Response.json(json, { status });
    }
    if (req.method === "POST" && isTokenEndpoint(url)) {
      const { status, json } = token(body, headers);
      return Response.json(json, { status, headers: { "cache-control": "no-store" } });
    }
    const sub = req.url.startsWith(`${eventsUrl}/v1/subscriptions`) ? /^\/v1\/subscriptions(?:\/([^/]+))?$/.exec(url.pathname) : null;
    if (sub) {
      const { status, json } = subscriptionsApi(req.method, sub[1], body, headers);
      return json === void 0 ? new Response(null, { status }) : Response.json(json, { status });
    }
    return Response.json({});
  };
  return {
    fetch: fakeFetch,
    eventsUrl,
    requests,
    sent,
    stored,
    refusals,
    tokens,
    subscriptions,
    secrets,
    secretFor(event) {
      const sub = [...subscriptions].reverse().find((s) => matchesFilter(s.filter, event.type) && (s.org === null || s.org === event.orgid));
      return sub ? secrets[sub.id] : void 0;
    },
    failNext(n) {
      failing = n;
    },
    reactionProblems(trigger, since = 0, only) {
      const problems = [];
      const hop = trigger.hopcount ?? 0;
      const correlation = trigger.correlationid ?? trigger.id;
      const entries = sent.slice(since).filter((s) => !only || only.includes(s));
      entries.forEach((entry) => {
        const e = EventEnvelope.safeParse(entry.event);
        if (!e.success) return;
        const where = `sent[${sent.indexOf(entry)}] ${e.data.type}`;
        if (!e.data.idempotencykey) problems.push(`${where}: no idempotencykey`);
        if (e.data.causationid !== trigger.id) problems.push(`${where}: causationid is ${e.data.causationid ?? "absent"}, not the trigger ${trigger.id}`);
        if (e.data.correlationid !== correlation) problems.push(`${where}: correlationid is ${e.data.correlationid ?? "absent"}, not ${correlation}`);
        if ((e.data.hopcount ?? 0) <= hop) problems.push(`${where}: hopcount ${e.data.hopcount ?? 0} is not above the trigger's ${hop}`);
      });
      return problems;
    }
  };
}
function bearerOrg(authorization) {
  const token = /^bearer\s+(\S+)$/i.exec(authorization ?? "")?.[1];
  const payload = token?.split(".")[1];
  if (!payload) return null;
  try {
    const claims = JSON.parse(atob(payload.replace(/-/g, "+").replace(/_/g, "/")));
    return typeof claims.org?.id === "string" ? claims.org.id : null;
  } catch {
    return null;
  }
}
function untracedRequests(requests) {
  return requests.filter((r) => !parseTraceparent(r.headers.traceparent)).map((r) => `${r.method} ${r.url}`);
}

// platform/packages/conformance/src/outbound.ts
var TRIGGER_HOP = 2;
var ORIGIN_ID = "evt_conformance_origin";
var byCausation = (event, trigger) => trigger === void 0 || event.causationid === trigger.id;
function bySubject(subjects) {
  return (event, trigger) => event.subject !== void 0 && (typeof subjects === "function" ? subjects(trigger) : subjects).includes(event.subject);
}
function windowOf(bus, attribute, trigger) {
  if (!attribute) return { sent: bus.sent, stored: bus.stored, requests: bus.requests, ignored: 0 };
  const mine = (event) => {
    const e = EventEnvelope.safeParse(event);
    return !e.success || attribute(e.data, trigger);
  };
  const sent = bus.sent.filter((s) => mine(s.event));
  const kept = new Set(sent.map((s) => s.request));
  const publishes = new Set(bus.sent.map((s) => s.request));
  return {
    sent,
    stored: bus.stored.filter((e) => attribute(e, trigger)),
    // A publish request is this work's when it carried an event that is; every other request counts.
    requests: bus.requests.filter((_q, i) => !publishes.has(i) || kept.has(i)),
    ignored: bus.sent.length - sent.length
  };
}
function reaction(app, ctx) {
  return ctx.memo("reaction", async () => {
    const e = envelopeOf(await app.inboundEvent(), "inboundEvent");
    if (typeof e === "string") return e;
    if (!subscribesTo(ctx.manifest, e.type)) return `inboundEvent type ${e.type} is not in events.subscribes`;
    const chain = [
      { actortype: "user", actorid: "usr_conformance_origin", fingerprint: stableHash("conformance-origin") },
      { actortype: "agent", actorid: "agt_conformance_relay", fingerprint: stableHash("conformance-relay") }
    ];
    const parsed = EventEnvelope.safeParse({ ...e, hopcount: TRIGGER_HOP, correlationid: ORIGIN_ID, originchain: formatOriginChain(chain), causationid: "evt_conformance_relay", traceparent: ENVELOPE_TRACEPARENT });
    if (!parsed.success) return `inboundEvent cannot carry a causal chain: ${parsed.error.message}`;
    const trigger = parsed.data;
    const bus = platformBus(ctx);
    const platform = { fetch: bus.fetch, eventsUrl: bus.eventsUrl, issuer: ctx.iss.issuer };
    bus.failNext(1);
    const secret = await secretFor(app, trigger);
    const first = await delivery(secret, trigger);
    await app.react(first.body, first.headers, platform).catch(() => void 0);
    const firstSent = windowOf(bus, app.attribute, trigger).sent.length;
    const again = await delivery(secret, trigger, { at: Math.floor(Date.now() / 1e3) - 5 });
    await app.react(again.body, again.headers, platform).catch(() => void 0);
    if (!bus.sent.length) return "the reaction published nothing through the fake bus: react must publish through platform.fetch to platform.eventsUrl";
    const window = windowOf(bus, app.attribute, trigger);
    if (!window.sent.length) return `the app sent ${window.ignored} events while reacting, and attribute named none of them as the reaction`;
    return { trigger, bus, window, redeliveredAt: firstSent };
  });
}
function platformBus(ctx) {
  const installable = installableScopes(ctx.manifest);
  return recordingBus({ app: ctx.appId, issuer: ctx.iss.issuer, ...installable.length ? { scopes: installable } : {} });
}
function selfInitiated(app, ctx) {
  return ctx.memo("publish", async () => {
    const bus = platformBus(ctx);
    await app.publish({ fetch: bus.fetch, eventsUrl: bus.eventsUrl, issuer: ctx.iss.issuer });
    return windowOf(bus, app.attribute, void 0);
  });
}
var OUTBOUND = ["react", "inboundEvent", "webhookSecret"];
var field = (r, pattern) => r.bus.reactionProblems(r.trigger, 0, r.window.sent).filter((p) => pattern.test(p));
var OUTBOUND_CHECKS = [
  {
    // Every reaction carries a key, and a retry or a redelivery sends the same keys, so the bus stores it once.
    id: "events.idempotency-key-stable",
    needs: [...OUTBOUND],
    async run(app, _iss, _appId, _m, ctx) {
      const r = await reaction(app, ctx);
      if (typeof r === "string") return r;
      const missing = field(r, /: no idempotencykey$/);
      if (missing.length) return missing.join("; ");
      const keysOf = (from, to) => new Set(r.window.sent.slice(from, to).map((s) => s.event.idempotencykey));
      const first = keysOf(0, r.redeliveredAt);
      const fresh = [...keysOf(r.redeliveredAt, r.window.sent.length)].filter((k) => !first.has(k));
      if (first.size && fresh.length) return `the redelivered trigger produced new keys (${fresh.join(", ")}); derive the key from the trigger, not the attempt`;
      if (!r.window.stored.length) return `no reaction was stored: the publish the bus failed was never sent again${r.bus.refusals.length ? ` (refused: ${r.bus.refusals.join("; ")})` : ""}`;
      return null;
    }
  },
  {
    id: "events.cause-carried",
    needs: [...OUTBOUND],
    async run(app, _iss, _appId, _m, ctx) {
      const r = await reaction(app, ctx);
      if (typeof r === "string") return r;
      const problems = field(r, /: (causationid|correlationid) /);
      return problems.length ? problems.join("; ") : null;
    }
  },
  {
    id: "events.hop-not-lowered",
    needs: [...OUTBOUND],
    async run(app, _iss, _appId, _m, ctx) {
      const r = await reaction(app, ctx);
      if (typeof r === "string") return r;
      const problems = field(r, /: hopcount /);
      return problems.length ? problems.join("; ") : null;
    }
  },
  {
    id: "trace.outbound-traceparent",
    needs: [...OUTBOUND],
    async run(app, _iss, _appId, _m, ctx) {
      const r = await reaction(app, ctx);
      if (typeof r === "string") return r;
      const bad = untracedRequests(r.window.requests);
      return bad.length ? `no valid traceparent on ${bad.join(", ")}` : null;
    }
  },
  {
    // The delivery's trace id goes on, under a span of the app's own, on every call and every event it publishes.
    id: "trace.inbound-continued",
    needs: [...OUTBOUND],
    async run(app, _iss, _appId, _m, ctx) {
      const r = await reaction(app, ctx);
      if (typeof r === "string") return r;
      const problems = [];
      const continues = (tp) => {
        const t = parseTraceparent(tp);
        return t !== null && t.traceId === DELIVERY_TRACE_ID && t.spanId !== DELIVERY_SPAN_ID && t.spanId !== PUBLISHER_SPAN_ID;
      };
      for (const q of r.window.requests) if (parseTraceparent(q.headers.traceparent) && !continues(q.headers.traceparent)) problems.push(`${q.method} ${q.url} carries ${q.headers.traceparent}`);
      for (const e of r.window.stored) if (!continues(e.traceparent)) problems.push(`event ${e.type} carries ${e.traceparent ?? "no traceparent"}`);
      return problems.length ? `not a new span of trace ${DELIVERY_TRACE_ID}: ${problems.join("; ")}` : null;
    }
  },
  {
    // With no delivery to continue, the app starts a trace of its own: every call it makes to Admetos still carries one.
    id: "trace.self-initiated-traceparent",
    needs: ["publish"],
    async run(app, _iss, _appId, _m, ctx) {
      const bus = await selfInitiated(app, ctx);
      if (!bus.requests.length) return "publish made no calls through platform.fetch: run the app's own publish (and subscription and token calls) through it";
      const bad = untracedRequests(bus.requests);
      if (bad.length) return `no valid traceparent on ${bad.join(", ")}`;
      const reused = bus.requests.filter((q) => parseTraceparent(q.headers.traceparent)?.traceId === DELIVERY_TRACE_ID);
      return reused.length ? `${reused.map((q) => `${q.method} ${q.url}`).join(", ")} continue a delivery's trace, but no delivery started this work` : null;
    }
  }
];

// platform/packages/conformance/src/policy.ts
async function listedTools(app) {
  const raw = await app.mcpTools();
  const tools = Array.isArray(raw) ? raw : raw?.tools;
  if (!Array.isArray(tools)) return "mcpTools must resolve to a tools/list result ({ tools: [...] }) or its tools array";
  const bad = tools.findIndex((t) => typeof t?.name !== "string");
  return bad === -1 ? tools : `mcpTools: tools[${bad}] has no name`;
}
var declarations = (m) => new Map((m.mcp?.tools ?? []).map((d) => [d.name, d]));
var irreversible = (d) => isIrreversibleEffect(d.effect) || d.irreversible === true;
var noMcp = (m) => m.mcp ? null : "the manifest declares no mcp";
var POLICY_CHECKS = [
  {
    // An undeclared tool is treated as destructive and irreversible at the gateway; a conforming app declares them all.
    id: "policy.tools-declared",
    needs: ["mcpTools"],
    notFor: noMcp,
    required: (m) => m.mcp ? "declares mcp" : null,
    async run(app, _iss, _appId, m) {
      const tools = await listedTools(app);
      if (typeof tools === "string") return tools;
      const declared = declarations(m);
      const missing = tools.filter((t) => !declared.has(t.name)).map((t) => t.name);
      return missing.length ? `listed but not in mcp.tools: ${missing.join(", ")}` : null;
    }
  },
  {
    // Destructive and external are irreversible; a tool the app itself marks destructive is declared so,
    // and one it marks open-world (it reaches past the app: a search engine, a URL) is not declared a read.
    id: "policy.irreversible-declared",
    needs: [],
    notFor: noMcp,
    async run(app, _iss, _appId, m) {
      const problems = [];
      for (const d of m.mcp?.tools ?? []) {
        if (isIrreversibleEffect(d.effect) && d.irreversible === false) problems.push(`${d.name}: ${d.effect} is always irreversible, so irreversible: false contradicts it`);
      }
      if (app.mcpTools) {
        const tools = await listedTools(app);
        if (typeof tools === "string") return tools;
        const declared = declarations(m);
        for (const t of tools) {
          const d = declared.get(t.name);
          if (!d) continue;
          if (t.annotations?.openWorldHint === true && d.effect === "read") problems.push(`${t.name}: annotated openWorldHint but declared read; a tool that reaches past the app is external (ADR 0025)`);
          if (t.annotations?.destructiveHint !== true || t.annotations.readOnlyHint === true) continue;
          if (!irreversible(d)) problems.push(`${t.name}: annotated destructiveHint but declared ${d.effect} and reversible; declare it destructive, or irreversible: true`);
        }
      }
      return problems.length ? problems.join("; ") : null;
    }
  },
  {
    // A tool that spends money leaves the org and touches billing: effect external, area billing.
    id: "policy.spend-declared",
    needs: ["spendingTools"],
    notFor: noMcp,
    async run(app, _iss, _appId, m) {
      const declared = declarations(m);
      const problems = app.spendingTools.flatMap((name) => {
        const d = declared.get(name);
        if (!d) return [`${name}: spends but is not in mcp.tools`];
        const wrong = [];
        if (d.effect !== "external") wrong.push(`effect is ${d.effect}, not external`);
        if (!(d.areas ?? []).includes("billing")) wrong.push("areas lacks billing");
        return wrong.length ? [`${name}: ${wrong.join(", ")}`] : [];
      });
      return problems.length ? problems.join("; ") : null;
    }
  }
];

// platform/packages/conformance/src/index.ts
var expectToken = (want, make, adapter = "acceptsToken") => async (app, iss, appId) => {
  const answer = await app[adapter](await make(iss, appAudience(appId)));
  const got = adapter === "acceptsAgentToken" ? answer === true || answer === "agent" : answer === true;
  return got === want ? null : want ? "valid token was refused" : "token was accepted but must be refused";
};
function grantedScopes(m) {
  const installable = installableScopes(m);
  return { person: [...m.auth.scopes], agent: m.auth.agents ? [...m.auth.agents.scopes] : installable.length ? installable : ["org:read"] };
}
function grantingIssuer(iss, m) {
  const g = grantedScopes(m);
  return {
    ...iss,
    accessToken: (o) => iss.accessToken({ ...o, scope: o.scope ?? g.person.join(" ") }),
    agentToken: (o) => iss.agentToken({ ...o, scope: o.scope ?? g.agent.join(" ") })
  };
}
var missingScope = (adapter, required, declared, where, make) => async (app, iss, appId, m) => {
  const needs = required(app);
  if (!needs.length) return "no required scopes were named; name the scopes the call needs";
  const undeclared = needs.filter((s) => !declared(m).includes(s));
  if (undeclared.length) return `${undeclared.join(", ")} not in ${where}, so no token Accounts mints for this app grants it`;
  const rest = declared(m).filter((s) => !needs.includes(s));
  const answer = await app[adapter](await make(iss, appAudience(appId), rest.join(" ")));
  const accepted = answer === true || adapter === "acceptsAgentToken" && answer === "agent";
  return accepted ? `a token granting ${rest.length ? rest.join(" ") : "no scope"} and none of ${needs.join(", ")} was accepted; enforce the call's scopes` : null;
};
var CHECKS = [
  { id: "token.valid-accepted", needs: ["acceptsToken"], run: expectToken(true, (i, a) => i.accessToken({ audience: a })) },
  { id: "token.expired-refused", needs: ["acceptsToken"], run: expectToken(false, (i, a) => i.accessToken({ audience: a, expiresIn: Math.floor(Date.now() / 1e3) - 120 })) },
  { id: "token.wrong-audience-refused", needs: ["acceptsToken"], run: expectToken(false, (i) => i.accessToken({ audience: appAudience("some-other-app") })) },
  { id: "token.wrong-issuer-refused", needs: ["acceptsToken"], run: expectToken(false, (i, a) => i.accessToken({ audience: a, issuer: "https://accounts.evil.example" })) },
  { id: "token.missing-org-refused", needs: ["acceptsToken"], run: expectToken(false, (i, a) => i.accessToken({ audience: a, org: null })) },
  { id: "token.id-token-refused", needs: ["acceptsToken"], run: expectToken(false, (i, a) => i.accessToken({ audience: a, typ: "JWT" })) },
  {
    id: "token.unsigned-refused",
    needs: ["acceptsToken"],
    run: expectToken(false, async (i, a) => {
      const [, payload] = (await i.accessToken({ audience: a })).split(".");
      const header = btoa(JSON.stringify({ alg: "none", typ: "at+jwt" })).replace(/=+$/, "");
      return `${header}.${payload}.`;
    })
  },
  {
    id: "token.missing-scope-refused",
    needs: ["acceptsToken", "requiredScopes"],
    run: missingScope("acceptsToken", (a) => a.requiredScopes, (m) => m.auth.scopes, "auth.scopes", (i, audience, scope) => i.accessToken({ audience, scope }))
  },
  { id: "token.agent-refused-for-people", needs: ["acceptsPersonToken"], run: expectToken(false, (i, a) => i.agentToken({ audience: a }), "acceptsPersonToken") },
  { id: "token.agent-valid-accepted", needs: ["acceptsAgentToken"], run: expectToken(true, (i, a) => i.agentToken({ audience: a }), "acceptsAgentToken") },
  {
    id: "token.agent-missing-scope-refused",
    needs: ["acceptsAgentToken", "requiredAgentScopes"],
    run: missingScope("acceptsAgentToken", (a) => a.requiredAgentScopes, (m) => m.auth.agents?.scopes ?? [], "auth.agents.scopes", (i, audience, scope) => i.agentToken({ audience, scope }))
  },
  {
    id: "token.agent-person-token-refused",
    needs: ["acceptsAgentToken"],
    run: expectToken(false, (i, a) => i.accessToken({ audience: a }), "acceptsAgentToken")
  },
  {
    // The gateway's token is for the gateway alone; an app takes only the exchanged token for its own audience (ADR 0012).
    id: "mcp.gateway-token-refused",
    needs: ["acceptsToken"],
    notFor: (m) => m.mcp ? null : "the manifest declares no mcp",
    run: expectToken(false, (i) => i.accessToken({ audience: MCP_AUDIENCE }))
  },
  {
    id: "webhook.signed-accepted",
    needs: ["receiveWebhook", "webhookSecret"],
    async run(app, _iss, _appId, m) {
      const event = signatureEvent(app, m);
      const body = JSON.stringify(event);
      const status = await app.receiveWebhook(body, { "admetos-signature": await signWebhook(await secretFor(app, event), body), "content-type": "application/json" });
      return status >= 200 && status < 300 ? null : `signed delivery got ${status}`;
    }
  },
  {
    id: "webhook.unsigned-refused",
    needs: ["receiveWebhook"],
    async run(app, _iss, _appId, m) {
      const status = await app.receiveWebhook(JSON.stringify(signatureEvent(app, m)), { "content-type": "application/json" });
      return status >= 400 ? null : `unsigned delivery got ${status}`;
    }
  },
  {
    id: "webhook.tampered-refused",
    needs: ["receiveWebhook", "webhookSecret"],
    async run(app, _iss, _appId, m) {
      const event = signatureEvent(app, m);
      const body = JSON.stringify(event);
      const header = await signWebhook(await secretFor(app, event), body);
      const status = await app.receiveWebhook(body.replace("task", "tusk"), { "admetos-signature": header, "content-type": "application/json" });
      return status >= 400 ? null : `tampered delivery got ${status}`;
    }
  },
  {
    id: "webhook.stale-refused",
    needs: ["receiveWebhook", "webhookSecret"],
    async run(app, _iss, _appId, m) {
      const event = signatureEvent(app, m);
      const body = JSON.stringify(event);
      const header = await signWebhook(await secretFor(app, event), body, Math.floor(Date.now() / 1e3) - 3600);
      const status = await app.receiveWebhook(body, { "admetos-signature": header, "content-type": "application/json" });
      return status >= 400 ? null : `replayed delivery got ${status}`;
    }
  },
  {
    // Every declared kind opens on the app's own hosts, with the record's id in the URL.
    id: "objects.urls-on-app-hosts",
    needs: [],
    notFor: (m) => m.objects.length ? null : "the manifest declares no objects",
    async run(_app, _iss, appId, m) {
      const hosts = new Set([m.homepage, ...m.auth.redirectUris].map((u) => new URL(u).host));
      const problems = m.objects.flatMap((o) => {
        const url = objectUrl(`urn:admetos:${appId}:${o.kind}:conformance-1`, m.objects);
        if (!url) return [`${o.kind}: no url`];
        const u = new URL(url);
        if (u.protocol !== "https:" || !hosts.has(u.host)) return [`${o.kind}: ${url} is not on the app's hosts`];
        return url.includes("conformance-1") ? [] : [`${o.kind}: ${url} does not carry the id`];
      });
      return problems.length ? problems.join("; ") : null;
    }
  },
  {
    id: "objects.events-name-their-record",
    needs: ["objectEvents"],
    async run(app, _iss, _appId, m) {
      const events = await app.objectEvents();
      if (!events.length) return "objectEvents returned no events";
      const problems = events.flatMap((e, i) => objectEventProblems(m, e).map((p) => `events[${i}]: ${p}`));
      return problems.length ? problems.join("; ") : null;
    }
  },
  {
    id: "logout.backchannel-accepted",
    needs: ["receiveLogout"],
    required: (m) => m.auth.backchannelLogoutUri ? "declares backchannelLogoutUri" : null,
    async run(app, iss, appId) {
      const status = await app.receiveLogout(await iss.logoutToken({ audience: appId, sid: "sess_test" }));
      return status === 200 || status === 204 ? null : `logout got ${status}`;
    }
  }
];
function objectEventProblems(m, input) {
  const parsed = EventEnvelope.safeParse(input);
  if (!parsed.success) return parsed.error.issues.map((i) => `${i.path.join(".") || "(envelope)"}: ${i.message}`);
  const e = parsed.data;
  const problems = [];
  if (!e.type.startsWith(`com.admetos.${m.id}.`) || !e.source.match(new RegExp(`^adm://${m.id}(/|$)`))) problems.push(`${e.type} from ${e.source} is outside ${m.id}`);
  else if (!m.events.publishes.some((p) => p.type === e.type)) problems.push(`${e.type} is not in events.publishes`);
  if (!e.subject || !OBJECT_URN_PATTERN.test(e.subject)) return [...problems, "subject is not an object urn (urn:admetos:<app>:<kind>:<id>)"];
  const urn = parseUrn(e.subject);
  if (!urn || urn.app !== m.id) return [...problems, `subject ${e.subject} is not a record of ${m.id}`];
  const decl = m.objects.find((o) => o.kind === urn.kind);
  if (!decl) problems.push(`subject kind ${urn.kind} is not declared in objects`);
  const data = EventObjectData.safeParse(e.data ?? {});
  if (!data.success) return [...problems, ...data.error.issues.map((i) => `data.${i.path.join(".")}: ${i.message}`)];
  if (decl && data.data.object && data.data.object.is !== decl.is) problems.push(`data.object is ${data.data.object.is}, but ${urn.kind} is declared ${decl.is}`);
  return problems;
}
var ALL_CHECKS = [...CHECKS, ...INBOUND_CHECKS, ...OUTBOUND_CHECKS, ...POLICY_CHECKS];
var RULE_IDS = ["manifest.valid", ...ALL_CHECKS.map((c) => c.id)];
async function runConformance(app, opts = {}) {
  const results = [];
  const manifest = checkManifest(app.manifest);
  results.push(manifest.ok ? { id: "manifest.valid", ok: true } : { id: "manifest.valid", ok: false, detail: manifest.problems.join("; ") });
  if (!manifest.ok) return { ok: false, results };
  const iss = grantingIssuer(opts.issuer ?? await mockIssuer(), manifest.manifest);
  const appId = manifest.manifest.id;
  const subject = { ...app, acceptsPersonToken: app.acceptsPersonToken ?? (manifest.manifest.auth.agents ? void 0 : app.acceptsToken) };
  const memos = /* @__PURE__ */ new Map();
  const ctx = {
    iss,
    appId,
    manifest: manifest.manifest,
    memo: (key, fn) => {
      if (!memos.has(key)) memos.set(key, fn());
      return memos.get(key);
    }
  };
  const accounting = app.notApplicable !== void 0;
  const listed = app.notApplicable ?? {};
  for (const check of ALL_CHECKS) {
    const missing = check.needs.filter((k) => subject[k] === void 0);
    const promised = check.required?.(manifest.manifest) ?? null;
    const inapplicable = check.notFor?.(manifest.manifest) ?? null;
    if (Object.hasOwn(listed, check.id)) {
      const reason = listed[check.id];
      if (typeof reason !== "string" || !reason.trim()) results.push({ id: check.id, ok: false, detail: "named not applicable with no reason; say why it does not apply" });
      else if (promised) results.push({ id: check.id, ok: false, detail: `named not applicable (${reason}), but the manifest ${promised}, so it applies` });
      else if (!missing.length && !inapplicable) results.push({ id: check.id, ok: false, detail: `named not applicable (${reason}), but every adapter it needs is supplied, so it would run: take it out of notApplicable` });
      else results.push({ id: check.id, ok: true, notApplicable: reason });
      continue;
    }
    if (inapplicable) {
      if (accounting) results.push({ id: check.id, ok: true, notApplicable: inapplicable });
      continue;
    }
    if (missing.length) {
      if (promised) results.push({ id: check.id, ok: false, detail: `manifest ${promised} but no ${missing.join(", ")} adapter was supplied` });
      else if (accounting) results.push({ id: check.id, ok: false, detail: `skipped: no ${missing.join(", ")} adapter; supply it, or name the rule in notApplicable with the reason it does not apply` });
      continue;
    }
    try {
      const problem = await check.run(subject, iss, appId, manifest.manifest, ctx);
      results.push(problem ? { id: check.id, ok: false, detail: problem } : { id: check.id, ok: true });
    } catch (err) {
      results.push({ id: check.id, ok: false, detail: err instanceof Error ? err.message : String(err) });
    }
  }
  for (const id of Object.keys(listed)) {
    if (id === "manifest.valid") results.push({ id, ok: false, detail: "named not applicable, but manifest.valid always runs" });
    else if (!ALL_CHECKS.some((c) => c.id === id)) results.push({ id, ok: false, detail: "named not applicable, but the suite has no rule with this id" });
  }
  return { ok: results.every((r) => r.ok), results };
}
function formatResults(results) {
  return results.map((r) => !r.ok ? `FAIL ${r.id}: ${r.detail ?? ""}` : r.notApplicable !== void 0 ? `n/a  ${r.id}: ${r.notApplicable}` : `ok   ${r.id}`).join("\n");
}
export {
  DELIVERY_TRACEPARENT,
  ENVELOPE_TRACEPARENT,
  FAKE_TOKEN_TTL_SECONDS,
  OTHER_ORG_ID,
  RULE_IDS,
  SIGNATURE_WINDOW_SECONDS,
  TEST_AGENT,
  TEST_ORG,
  byCausation,
  bySubject,
  formatResults,
  grantedScopes,
  mockIssuer,
  objectEventProblems,
  recordingBus,
  runConformance,
  untracedRequests
};
