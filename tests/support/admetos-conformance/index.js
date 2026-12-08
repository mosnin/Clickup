// Vendored from the Admetos repository (https://github.com/mosnin/Admetos), Apache-2.0:
// platform/packages/conformance/src, with the parts of platform/packages/contracts/src and
// platform/packages/sdk/src it uses bundled in.
// commit: d79bd75348b455eebab58190260e181d4070b183
// built with esbuild 0.28.2 by scripts/vendor-admetos-conformance.mjs. Do not edit by hand.
// content-sha256: 738961ff5886c52cfc5461d3dbd7867753f42ac402526b8f392a2210fb299dbe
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
  "realtime:subscribe": "Receive live updates",
  "research:read": "Search and read the web with citations, paid from the wallet",
  "research:run": "Start deep research tasks, paid from the wallet",
  "catalog:call": "Call read-only tools from the tool catalog, paid from the wallet"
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
  actortype: ActorType,
  /** The trace the event was published in (its `traceparent`'s trace id); its webhook deliveries continue it. */
  traceId: z4.string().regex(/^[0-9a-f]{32}$/).nullish()
});
var TypeFilter = z4.string().regex(/^com\.admetos\.(([a-z0-9_.-]+|\*)(\.\*)?|\*\.[a-z][a-z0-9_]*\.([a-z][a-z0-9_]*|\*))$/);
var APP_WILDCARD = /^com\.admetos\.\*\.([a-z][a-z0-9_]*)\.([a-z][a-z0-9_]*|\*)$/;
var TYPE_PARTS = /^com\.admetos\.([a-z][a-z0-9-]*)\.([a-z][a-z0-9_]*)\.([a-z][a-z0-9_]*)$/;
function parseAppWildcard(filter) {
  const m = APP_WILDCARD.exec(filter);
  return m ? { entity: m[1], verb: m[2] } : null;
}
function matchesFilter(filter, type) {
  if (filter === "com.admetos.*") return true;
  const wild = parseAppWildcard(filter);
  if (wild) {
    const t = TYPE_PARTS.exec(type);
    return !!t && t[2] === wild.entity && (wild.verb === "*" || t[3] === wild.verb);
  }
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
  personErased: "com.admetos.accounts.person.erased",
  signingKeyRetired: "com.admetos.accounts.signing_key.retired"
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
var SigningKeyRetiredData = z4.object({ kid: Id });
var ACCOUNTS_EVENT_DATA = {
  [ACCOUNTS_EVENT_TYPES.memberRemoved]: MemberRemovedData,
  [ACCOUNTS_EVENT_TYPES.memberRoleChanged]: MemberRoleChangedData,
  [ACCOUNTS_EVENT_TYPES.organizationDeleted]: OrganizationDeletedData,
  [ACCOUNTS_EVENT_TYPES.installationRemoved]: InstallationRemovedData,
  [ACCOUNTS_EVENT_TYPES.agentRevoked]: AgentRevokedData,
  [ACCOUNTS_EVENT_TYPES.personErased]: PersonErasedData,
  [ACCOUNTS_EVENT_TYPES.signingKeyRetired]: SigningKeyRetiredData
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
import { z as z10 } from "zod";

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

// platform/packages/contracts/src/research.ts
import { z as z7 } from "zod";
var RESEARCH_APP = "research";
var ResearchUrl = z7.string().url().max(2048);
var Citation = z7.object({
  url: ResearchUrl,
  title: z7.string().max(500).optional(),
  excerpts: z7.array(z7.string().max(4e3)).max(10).default([])
});
var SearchHit = z7.object({
  url: ResearchUrl,
  title: z7.string().max(500).optional(),
  publishedAt: z7.string().max(40).optional(),
  excerpts: z7.array(z7.string().max(4e3)).max(20)
});
var ExtractedPage = z7.object({
  url: ResearchUrl,
  title: z7.string().max(500).optional(),
  publishedAt: z7.string().max(40).optional(),
  excerpts: z7.array(z7.string().max(8e3)).max(20),
  content: z7.string().max(2e5).optional()
});
var FoundEntity = z7.object({
  name: z7.string().max(300),
  url: ResearchUrl.optional(),
  description: z7.string().max(2e3).optional()
});
var Confidence = z7.enum(["high", "medium", "low"]);
var Basis = z7.object({
  field: z7.string().max(200),
  citations: z7.array(Citation).max(20),
  reasoning: z7.string().max(4e3).optional(),
  confidence: Confidence.optional()
});
var RECEIPT_KINDS = ["search", "extract", "entities", "task", "catalog.call"];
var ResearchReceipt = z7.object({
  id: z7.string().regex(/^rsr_[a-z0-9]{16,32}$/),
  at: z7.string(),
  kind: z7.enum(RECEIPT_KINDS),
  provider: z7.string().max(40),
  providerRef: z7.string().max(200).nullable(),
  costMicros: z7.number().int().nonnegative(),
  resultHash: z7.string().regex(/^sha256:[0-9a-f]{64}$/),
  traceId: z7.string().nullable()
});
var AgentRef = AgentId;
var MaxCost = z7.number().int().positive().max(1e8);
var SEARCH_MODES = ["fast", "advanced"];
var SearchRequest = z7.object({
  objective: z7.string().min(1).max(5e3),
  queries: z7.array(z7.string().min(1).max(200)).min(1).max(5),
  mode: z7.enum(SEARCH_MODES).default("advanced"),
  maxResults: z7.number().int().min(1).max(20).default(10),
  agentId: AgentRef.optional(),
  maxCostMicros: MaxCost.optional()
});
var ExtractRequest = z7.object({
  urls: z7.array(ResearchUrl).min(1).max(10),
  objective: z7.string().max(5e3).optional(),
  fullContent: z7.boolean().default(false),
  agentId: AgentRef.optional(),
  maxCostMicros: MaxCost.optional()
});
var EntitiesRequest = z7.object({
  entityType: z7.enum(["companies", "people"]),
  objective: z7.string().min(1).max(5e3),
  limit: z7.number().int().min(5).max(100).default(10),
  agentId: AgentRef.optional(),
  maxCostMicros: MaxCost.optional()
});
var PROCESSORS = ["lite", "base", "core", "core2x", "pro", "ultra", "ultra2x", "ultra4x", "ultra8x"];
var OutputSchema = z7.object({ type: z7.literal("object"), properties: z7.record(z7.string(), z7.unknown()) }).passthrough().refine((s) => Object.keys(s.properties).length <= 30, "at most 30 output properties").refine((s) => JSON.stringify(s).length <= 1e4, "output schema over 10 KB");
var TaskRequest = z7.object({
  input: z7.union([z7.string().min(1).max(15e3), z7.record(z7.string(), z7.unknown())]),
  processor: z7.enum(PROCESSORS).default("base"),
  outputSchema: OutputSchema.optional(),
  agentId: AgentRef.optional(),
  maxCostMicros: MaxCost.optional()
});
var TASK_STATES = ["running", "completed", "failed"];
var ResearchTask = z7.object({
  id: z7.string().regex(/^rtk_[a-z0-9]{16,32}$/),
  state: z7.enum(TASK_STATES),
  processor: z7.enum(PROCESSORS),
  createdAt: z7.string(),
  finishedAt: z7.string().nullable(),
  output: z7.unknown().optional(),
  basis: z7.array(Basis).optional(),
  error: z7.string().max(500).optional(),
  receipt: ResearchReceipt
});
var CatalogToolId = z7.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}(\.[a-z0-9][a-z0-9_-]{0,63}){0,7}$/);
var CATALOG_KINDS = ["routed", "data", "utility", "account", "action"];
var CatalogEntry = z7.object({
  id: CatalogToolId,
  title: z7.string().max(300),
  description: z7.string().max(4e3).optional(),
  provider: z7.string().max(100).optional(),
  kind: z7.enum(CATALOG_KINDS),
  ownAccount: z7.boolean(),
  method: z7.string().max(10),
  costMicros: z7.number().int().nonnegative().nullable(),
  async: z7.boolean(),
  inputSchema: z7.record(z7.string(), z7.unknown()).optional()
});
var CatalogSearchRequest = z7.object({
  query: z7.string().min(1).max(200),
  limit: z7.number().int().min(1).max(25).default(10)
});
var CatalogCallRequest = z7.object({
  tool: CatalogToolId,
  arguments: z7.record(z7.string(), z7.unknown()).default({}),
  agentId: AgentRef.optional(),
  maxCostMicros: MaxCost.optional()
});
var ResearchTaskEventData = z7.object({
  taskId: z7.string(),
  app: z7.string(),
  agentId: AgentRef.nullable(),
  processor: z7.enum(PROCESSORS),
  state: z7.enum(["completed", "failed"]),
  receiptId: z7.string(),
  costMicros: z7.number().int().nonnegative()
});

// platform/packages/contracts/src/objects.ts
import { z as z8 } from "zod";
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
  "file",
  // bytes with a name: a recording, an upload, an export
  "claim"
  // what an agent said its work would do, checked later by someone else (ADR 0030)
];
var UniversalKind = z8.enum(UNIVERSAL_KINDS);
var ObjectKind = z8.string().regex(/^[a-z][a-z0-9_]{0,39}$/, "lowercase letters, digits and underscores");
var ObjectLocalId = z8.string().regex(/^[A-Za-z0-9._~-]{1,128}$/);
var OBJECT_URN_PATTERN = /^urn:admetos:([a-z][a-z0-9-]*[a-z0-9]):([a-z][a-z0-9_]{0,39}):([A-Za-z0-9._~-]{1,128})$/;
var ObjectUrn = z8.string().max(256).regex(OBJECT_URN_PATTERN, "urn:admetos:<app>:<kind>:<id>");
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
var LinkRelation = z8.enum(LINK_RELATIONS);
var Ref = z8.object({
  urn: ObjectUrn,
  is: UniversalKind.optional(),
  title: z8.string().max(200).optional()
});
var Link = Ref.extend({ rel: LinkRelation });
var MAX_LINKS = 20;
var isoTime = z8.string().datetime({ offset: true });
var VERDICT_OUTCOMES = ["met", "missed", "refuted", "unevaluable"];
var VerdictOutcome = z8.enum(VERDICT_OUTCOMES);
var ObjectCard = z8.discriminatedUnion("is", [
  z8.object({
    is: z8.literal("person"),
    title: z8.string().max(200),
    email: z8.string().email().max(254).optional(),
    org: z8.string().max(200).optional(),
    organization: Ref.optional()
  }),
  z8.object({ is: z8.literal("organization"), title: z8.string().max(200), domain: z8.string().max(253).optional() }),
  z8.object({ is: z8.literal("agent"), title: z8.string().max(200), status: z8.enum(["active", "paused", "stopped"]).optional() }),
  z8.object({
    is: z8.literal("work"),
    title: z8.string().max(200),
    state: z8.enum(["open", "active", "done", "canceled"]),
    due: isoTime.optional(),
    assignee: Ref.optional()
  }),
  z8.object({ is: z8.literal("document"), title: z8.string().max(200), excerpt: z8.string().max(500).optional() }),
  z8.object({ is: z8.literal("thread"), title: z8.string().max(200) }),
  z8.object({ is: z8.literal("message"), title: z8.string().max(200), author: Ref.optional(), at: isoTime.optional() }),
  z8.object({ is: z8.literal("meeting"), title: z8.string().max(200), starts: isoTime.optional(), ends: isoTime.optional() }),
  z8.object({ is: z8.literal("run"), title: z8.string().max(200), state: z8.enum(["queued", "running", "succeeded", "failed", "canceled"]) }),
  z8.object({ is: z8.literal("file"), title: z8.string().max(200), mediaType: z8.string().max(100).optional(), bytes: z8.number().int().nonnegative().optional() }),
  /** The claim's statement as its title; `outcome` once graded. */
  z8.object({ is: z8.literal("claim"), title: z8.string().max(200), state: z8.enum(["open", "graded"]), due: isoTime.optional(), outcome: VerdictOutcome.optional() }).refine((c) => c.state === "graded" === (c.outcome !== void 0), "an outcome comes with state graded, and only with it")
]);
var ObjectDeclaration = z8.object({
  kind: ObjectKind,
  is: UniversalKind,
  url: z8.string().url().max(300).refine((u) => u.startsWith("https://") && u.split("{id}").length === 2, "https template with exactly one {id}"),
  description: z8.string().max(200).optional()
});
var EventObjectData = z8.object({
  object: ObjectCard.optional(),
  links: z8.array(Link).max(MAX_LINKS).optional()
});
function objectUrl(urn, objects) {
  const p = parseUrn(urn);
  if (!p) return null;
  const decl = objects.find((o) => o.kind === p.kind);
  return decl ? decl.url.replace("{id}", encodeURIComponent(p.id)) : null;
}

// platform/packages/contracts/src/policy.ts
import { z as z9 } from "zod";
var POLICY_VERSION = 1;
var POLICY_EFFECTS = ["read", "write", "destructive", "external"];
var PolicyEffect = z9.enum(POLICY_EFFECTS);
var POLICY_ENVIRONMENTS = ["production", "staging", "development"];
var PolicyEnvironment = z9.enum(POLICY_ENVIRONMENTS);
var SENSITIVE_AREAS = ["auth", "billing", "secrets"];
var SensitiveArea = z9.enum(SENSITIVE_AREAS);
var POLICY_DECISIONS = ["allow", "deny", "require_approval"];
var PolicyDecisionKind = z9.enum(POLICY_DECISIONS);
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
var PolicyReasonCode = z9.enum(POLICY_REASON_CODES);
var Sha256Ref = z9.string().regex(/^sha256:[0-9a-f]{64}$/);
var TraceId = z9.string().regex(/^(?!0{32})[0-9a-f]{32}$/);
var DelegationHop = z9.object({
  kind: z9.enum(["person", "agent", "client"]),
  id: z9.string().min(1).max(200)
});
var PolicyPrincipal = z9.object({
  kind: z9.enum(["person", "agent"]),
  /** The person's user id, or the agent's `agt_…` id. */
  id: z9.string().min(1).max(200),
  org: z9.object({ id: z9.string().min(1).max(200), slug: Slug }),
  /** The token's org role: owner, admin or member for a person, `agent` for an agent. */
  role: z9.enum([...MemberRole.options, AGENT_ROLE]),
  scopes: z9.array(z9.string().min(1).max(100)).max(100),
  /** The chain the token records: for a person through an MCP client, the client; for a delegated token, each `act` hop. */
  delegation: z9.array(DelegationHop).max(10)
});
var MAX_TOOL_FACTS = 8;
var MAX_DECLARED_CARDINALITY = 1e5;
var FactName = z9.string().regex(/^[a-z][A-Za-z0-9]{0,39}$/);
var FactCount = z9.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
var FACT_ID_PATTERN = /^[A-Za-z0-9._~:-]{1,128}$/;
var FACT_DOMAIN_PATTERN = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;
var FACT_ENUM_PATTERN = /^[A-Za-z0-9._~-]{1,64}$/;
var CallFact = z9.discriminatedUnion("type", [
  z9.object({ name: FactName, type: z9.literal("urn"), value: ObjectUrn }),
  z9.object({ name: FactName, type: z9.literal("id"), value: z9.string().regex(FACT_ID_PATTERN) }),
  z9.object({ name: FactName, type: z9.literal("domain"), value: z9.string().regex(FACT_DOMAIN_PATTERN) }),
  z9.object({ name: FactName, type: z9.literal("count"), value: FactCount }),
  z9.object({ name: FactName, type: z9.literal("amount"), value: FactCount }),
  z9.object({ name: FactName, type: z9.literal("enum"), value: z9.string().regex(FACT_ENUM_PATTERN) })
]);
var CallFacts = z9.array(CallFact).max(MAX_TOOL_FACTS).refine((fs) => new Set(fs.map((f) => f.name)).size === fs.length, "each fact once");
var CallCardinality = z9.object({
  records: z9.number().int().min(0).max(MAX_DECLARED_CARDINALITY).optional(),
  recipients: z9.number().int().min(0).max(MAX_DECLARED_CARDINALITY).optional()
});
var PolicyAction = z9.object({
  /** The app's manifest id. */
  app: Slug,
  /** The tool's name inside the app (not the federated `<app>_<tool>`). */
  tool: z9.string().regex(/^[A-Za-z0-9_.-]{1,128}$/),
  /** The record the call acts on, when the manifest names the argument that holds it. */
  target: ObjectUrn.optional(),
  effect: PolicyEffect,
  /** True for destructive and external effects, and for any tool the manifest marks irreversible. */
  irreversible: z9.boolean(),
  areas: z9.array(SensitiveArea).max(SENSITIVE_AREAS.length),
  environment: PolicyEnvironment.optional(),
  /** False when the manifest says nothing about the tool, so the gateway assumed the worst (see `UNDECLARED_TOOL`). */
  declared: z9.boolean(),
  /** SHA-256 of the canonical JSON of the arguments: what an approval is bound to. */
  argumentsHash: Sha256Ref,
  /**
   * The tool's declared facts, read from this call's arguments (ADR 0031
   * decision 2). For the decision point and the org's own receipts and audit
   * only: never onto an event, never to another app. Absent or partial when
   * the tool declares none or an argument does not hold one; a policy that
   * needs a missing fact fails closed.
   */
  facts: CallFacts.optional(),
  /** How many records and recipients this call touches, from the tool's declared cardinality. Never on a read. */
  cardinality: CallCardinality.optional()
});
var PolicyContext = z9.object({
  traceId: TraceId,
  /** When the gateway asked, ISO 8601. */
  at: z9.string().datetime(),
  /**
   * The held call this request re-checks before it runs (ADR 0026), so the
   * decision point's receipt names the approval. It changes nothing about the
   * decision: an approved call runs only if the fresh decision allows it, or
   * asks for approvals the recorded votes already satisfy.
   */
  approval: z9.string().regex(/^apr_[0-9a-z]{26}$/).optional()
});
var PolicyRequest = z9.object({
  version: z9.literal(POLICY_VERSION),
  principal: PolicyPrincipal,
  action: PolicyAction,
  context: PolicyContext
});
var PolicyReason = z9.object({
  code: PolicyReasonCode,
  /** The org policy that decided it, when one did. */
  policy: z9.string().max(200).optional(),
  message: z9.string().max(500).optional()
});
var ApprovalObligation = z9.object({
  type: z9.literal("approval"),
  /** The rule that asked for it. */
  reason: PolicyReasonCode,
  /** How many distinct principals must approve. */
  count: z9.number().int().min(1).max(5),
  /** Who may approve. A person may always stand in for an agent; an agent never for a person. */
  approvers: z9.array(z9.enum(["person", "agent"])).min(1),
  /** A person approver must hold this role (owner counts as admin). */
  role: z9.literal("admin").optional(),
  /** Agent approvers must hold different roles from each other. */
  distinctRoles: z9.boolean(),
  excludeRequester: z9.literal(true),
  argumentsHash: Sha256Ref
});
var PolicyObligation = z9.discriminatedUnion("type", [ApprovalObligation]);
var PolicyDecision = z9.object({
  version: z9.literal(POLICY_VERSION),
  decision: PolicyDecisionKind,
  reasons: z9.array(PolicyReason).min(1).max(20),
  obligations: z9.array(PolicyObligation).max(10),
  /** The decision's audit record at the decision point. */
  receipt: z9.object({ id: z9.string().min(1).max(100), at: z9.string().datetime() }),
  traceId: TraceId,
  /** How long the gateway may reuse this answer for the identical request. Clamped by `POLICY_CACHE_CEILING_SECONDS`. */
  maxAgeSeconds: z9.number().int().min(0).max(60)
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
var ToolName = z9.string().regex(/^[A-Za-z0-9_.-]{1,128}$/);
var ToolArgument = z9.string().min(1).max(64);
var FACT_TYPES = ["urn", "id", "domain", "count", "amount", "enum"];
var FactType = z9.enum(FACT_TYPES);
var ToolFact = z9.object({
  name: FactName,
  argument: ToolArgument,
  type: FactType,
  /** The values an `enum` fact may take; only with `enum`. */
  values: z9.array(z9.string().regex(/^[A-Za-z0-9._~-]{1,64}$/)).min(1).max(50).optional()
}).refine((f) => f.type === "enum" === (f.values !== void 0), "values come with type enum, and only with it");
var CardinalitySource = z9.union([
  z9.number().int().min(1).max(MAX_DECLARED_CARDINALITY),
  z9.object({ argument: ToolArgument, max: z9.number().int().min(1).max(MAX_DECLARED_CARDINALITY).optional() })
]);
var ToolCardinality = z9.object({ records: CardinalitySource.optional(), recipients: CardinalitySource.optional() }).refine((c) => c.records !== void 0 || c.recipients !== void 0, "name records, recipients or both");
var CallPointer = z9.string().max(200).regex(/^\/(arguments|result)(\/([^~/]|~[01])*)*$/, "a JSON pointer under /arguments or /result");
var ToolCallTemplate = z9.object({
  tool: ToolName,
  arguments: z9.record(ToolArgument, CallPointer).refine((a) => Object.keys(a).length <= 20, "at most 20 arguments")
});
var ToolCompensation = z9.union([z9.enum(["none", "manual"]), ToolCallTemplate]);
var TOOL_OUTPUTS = ["trusted", "untrusted"];
var ToolOutput = z9.enum(TOOL_OUTPUTS);
var ToolPolicyDeclaration = z9.object({
  name: ToolName,
  effect: PolicyEffect,
  /** Mark a write that cannot be taken back (a merge to a protected branch, say). Destructive and external are always irreversible. */
  irreversible: z9.boolean().optional(),
  areas: z9.array(SensitiveArea).max(SENSITIVE_AREAS.length).optional(),
  /**
   * The environment the tool acts on: fixed, or read from one of its
   * arguments. An argument that is missing or holds another value counts as
   * production.
   */
  environment: z9.union([PolicyEnvironment, z9.object({ argument: z9.string().min(1).max(64) })]).optional(),
  /** The argument holding the URN of the record the tool acts on. */
  target: z9.object({ argument: ToolArgument }).optional(),
  /** How many records and recipients a call touches. Only on a tool that changes something. */
  cardinality: ToolCardinality.optional(),
  /** Argument values the policy point may read, each named and typed. */
  facts: z9.array(ToolFact).max(MAX_TOOL_FACTS).optional(),
  /** How a call is taken back. Only on a tool that changes something. */
  compensation: ToolCompensation.optional(),
  /** A `read` tool of the same app that shows the record's current state, called with arguments from the call. */
  observe: ToolCallTemplate.optional(),
  output: ToolOutput.optional()
});
function declaredArguments(d) {
  const out = [];
  if (d.environment && typeof d.environment === "object") out.push({ field: "environment", argument: d.environment.argument });
  if (d.target) out.push({ field: "target", argument: d.target.argument });
  for (const k of ["records", "recipients"]) {
    const c = d.cardinality?.[k];
    if (c !== void 0 && typeof c === "object") out.push({ field: `cardinality.${k}`, argument: c.argument });
  }
  for (const f of d.facts ?? []) out.push({ field: `facts.${f.name}`, argument: f.argument });
  for (const [field2, t] of [["compensation", d.compensation], ["observe", d.observe]]) {
    if (!t || typeof t !== "object") continue;
    for (const [param, pointer] of Object.entries(t.arguments)) {
      const m = /^\/arguments\/([^/]+)/.exec(pointer);
      if (m) out.push({ field: `${field2}.arguments.${param}`, argument: m[1].replace(/~1/g, "/").replace(/~0/g, "~") });
    }
  }
  return out;
}
function toolDeclarationProblems(tools) {
  const problems = [];
  const byName = new Map(tools.map((t) => [t.name, t]));
  for (const d of tools) {
    const at = `mcp.tools.${d.name}`;
    const names = (d.facts ?? []).map((f) => f.name);
    if (new Set(names).size !== names.length) problems.push(`${at}.facts: each name once`);
    if (d.effect === "read") {
      for (const field2 of ["cardinality", "compensation"]) if (d[field2] !== void 0) problems.push(`${at}.${field2}: a read changes nothing`);
    }
    if (d.cardinality?.recipients !== void 0 && d.effect !== "external") problems.push(`${at}.cardinality.recipients: only a tool whose effect is external reaches recipients`);
    for (const k of ["records", "recipients"]) {
      const c = d.cardinality?.[k];
      if (c !== void 0 && typeof c === "object" && c.argument === d.target?.argument) problems.push(`${at}.cardinality.${k}: reads the target argument, which holds one record`);
    }
    if (d.compensation && typeof d.compensation === "object") {
      const inverse = byName.get(d.compensation.tool);
      if (!inverse) problems.push(`${at}.compensation: ${d.compensation.tool} is not in mcp.tools`);
      else if (inverse.effect === "read") problems.push(`${at}.compensation: ${d.compensation.tool} is a read and changes nothing back`);
      else if (inverse.effect === "external") problems.push(`${at}.compensation: ${d.compensation.tool} is external; taking a call back must stay inside the app`);
    }
    if (d.observe) {
      const reader = byName.get(d.observe.tool);
      if (!reader) problems.push(`${at}.observe: ${d.observe.tool} is not in mcp.tools`);
      else if (reader.effect !== "read") problems.push(`${at}.observe: ${d.observe.tool} is ${reader.effect}, not read`);
    }
  }
  return problems;
}
var PendingApproval = z9.object({
  status: z9.literal("pending_approval"),
  tool: z9.string(),
  reasons: z9.array(PolicyReason).min(1),
  obligations: z9.array(PolicyObligation).min(1),
  argumentsHash: Sha256Ref,
  receipt: z9.object({ id: z9.string(), at: z9.string() }),
  traceId: TraceId,
  /**
   * The held call (ADR 0026): its handle, where to follow it, and when it
   * lapses. Absent when the call could not be held (its arguments are over
   * `MAX_HELD_ARGUMENTS_BYTES`); then nothing waits and the caller asks again
   * some other way.
   */
  approval: z9.object({ id: z9.string(), url: z9.string().url(), expiresAt: z9.string().datetime() }).optional()
});

// platform/packages/contracts/src/manifest.ts
var HttpsUrl = z10.string().url().refine((u) => new URL(u).protocol === "https:", "must be https");
var LoopbackRedirectUri = z10.string().url().refine((u) => {
  const url = new URL(u);
  return url.protocol === "http:" && (url.hostname === "127.0.0.1" || url.hostname === "[::1]") && !url.port && !url.hash && !url.username;
}, "must be http://127.0.0.1/<path> or http://[::1]/<path>, without a port");
var AppManifest = z10.object({
  $schema: z10.string().optional(),
  manifestVersion: z10.literal(1),
  id: Slug,
  name: z10.string().min(1).max(60),
  description: z10.string().min(1).max(280),
  homepage: HttpsUrl,
  publisher: z10.object({
    name: z10.string().min(1).max(100),
    url: HttpsUrl,
    /** first-party apps are published by Admetos itself */
    firstParty: z10.boolean().default(false)
  }),
  auth: z10.object({
    redirectUris: z10.array(HttpsUrl).min(1).max(10),
    postLogoutRedirectUris: z10.array(HttpsUrl).max(10).default([]),
    backchannelLogoutUri: HttpsUrl.optional(),
    scopes: z10.array(Scope).min(1).refine((s) => s.includes("openid"), "openid is required"),
    /**
     * A public client for the app's CLI, desktop app or agents: PKCE with
     * loopback redirects, and the device authorization grant (RFC 8628) for
     * anything that cannot receive a redirect. Same scopes and audience.
     */
    native: z10.object({ redirectUris: z10.array(LoopbackRedirectUri).min(1).max(10) }).optional(),
    /**
     * Agent tokens this app accepts (ADR 0011): the scopes an agent Govern
     * verified may hold here, from `scopes` and never a person's. Absent: the
     * app accepts no agent tokens, and Accounts mints none for it.
     */
    agents: z10.object({ scopes: z10.array(Scope).min(1) }).optional()
  }),
  events: z10.object({
    publishes: z10.array(z10.object({ type: z10.string().regex(EVENT_TYPE_PATTERN), description: z10.string().max(200).optional(), schema: HttpsUrl.optional() })).max(200).default([]),
    subscribes: z10.array(z10.object({ filter: TypeFilter, endpoint: HttpsUrl })).max(50).default([])
  }).default({ publishes: [], subscribes: [] }),
  /**
   * The app's Streamable HTTP MCP endpoint. The org's gateway (ADR 0012)
   * federates its tools under `<id>_<tool>`, calling it with an Admetos access
   * token for this app's audience: a person's, or an agent's when the app
   * declares `auth.agents`.
   */
  mcp: z10.object({
    url: HttpsUrl,
    /**
     * What each tool does, for the policy plane (ADR 0025): its effect, the
     * areas it touches, the environment and record it acts on. The gateway
     * trusts this and never the caller. A tool left out is treated as
     * destructive and irreversible, so an agent cannot call it without sign-off.
     */
    tools: z10.array(ToolPolicyDeclaration).max(500).default([])
  }).optional(),
  /**
   * The app's nouns in the shared model (objects.ts): each kind it owns, the
   * universal kind it is, and where a person opens one. Declaring a kind is
   * what lets every other app link to, show and open this app's records.
   */
  objects: z10.array(ObjectDeclaration).max(50).default([]).refine((o) => new Set(o.map((d) => d.kind)).size === o.length, "each kind once"),
  /** Universal links: URLs this app can open in place, ecosystem-wide. */
  links: z10.array(z10.object({ pattern: z10.string().max(200), description: z10.string().max(200).optional() })).max(50).default([]),
  onboarding: z10.object({ intentUrl: HttpsUrl }).optional(),
  categories: z10.array(z10.string().max(40)).max(5).default([])
});
var RESERVED_APP_IDS = ["accounts", "admetos", "agents", "billing", "console", "edge", "events", "mcp", "research"];
var FIRST_PARTY_SERVICE_IDS = [MCP_GATEWAY_APP, BILLING_APP, AGENT_LAYER_APP, RESEARCH_APP];
function isReservedAppId(id, firstParty) {
  if (firstParty && FIRST_PARTY_SERVICE_IDS.includes(id)) return false;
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
  problems.push(...toolDeclarationProblems(m.mcp?.tools ?? []));
  for (const o of m.objects) {
    if (o.is === "claim" !== (o.kind === "claim")) problems.push(`objects.${o.kind}: the noun claim is a claim, and only it`);
  }
  const claims = m.events.publishes.filter((p) => /\.claim\.(made|graded)$/.test(p.type));
  if (claims.length && !m.objects.some((o) => o.kind === "claim")) problems.push(`publishes ${claims.map((p) => p.type).join(", ")} without declaring the object kind claim`);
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
import { z as z11 } from "zod";
var HELD_CALL_TTL_SECONDS = 24 * 60 * 60;
var MAX_HELD_ARGUMENTS_BYTES = 64 * 1024;
var MAX_HELD_RESULT_BYTES = 256 * 1024;
var ApprovalHandle = z11.string().regex(/^apr_[0-9a-z]{26}$/);
var ApprovalVote = z11.object({
  principal: z11.object({
    kind: z11.enum(["person", "agent"]),
    id: z11.string().min(1).max(200),
    /** A person's org role (owner, admin, member); an agent's role at Govern. */
    role: z11.string().min(1).max(64)
  }),
  decision: z11.enum(["approve", "deny"]),
  at: z11.string().datetime()
});
var APPROVAL_STATUSES = ["pending", "approved", "denied", "expired", "executed", "failed", "refused"];
var ApprovalStatus = z11.enum(APPROVAL_STATUSES);
var ApprovalOpen = z11.object({
  handle: ApprovalHandle,
  request: PolicyRequest,
  obligations: z11.array(ApprovalObligation).min(1).max(10),
  receipt: z11.object({ id: z11.string().min(1).max(100), at: z11.string().datetime() }),
  expiresAt: z11.string().datetime()
});
var ApprovalState = z11.object({
  handle: ApprovalHandle,
  orgId: z11.string().min(1).max(200),
  status: ApprovalStatus,
  obligations: z11.array(ApprovalObligation).min(1).max(10),
  argumentsHash: Sha256Ref,
  votes: z11.array(ApprovalVote).max(50),
  expiresAt: z11.string().datetime(),
  decidedAt: z11.string().datetime().optional()
});
var ApprovalOutcome = z11.object({
  outcome: z11.enum(["executed", "failed", "refused"]),
  /** For `refused`: why the re-check would not run it. For `failed`: `interrupted` when the call left and no usable answer came, so it may have run (ADR 0038). */
  reason: z11.string().max(64).optional(),
  resultHash: Sha256Ref.optional(),
  /** The decision point's receipt for the re-check at run time. */
  receipt: z11.object({ id: z11.string().min(1).max(100), at: z11.string().datetime() }).optional(),
  traceId: TraceId
});

// platform/packages/contracts/src/claims.ts
import { z as z12 } from "zod";
var CLAIM_VERSION = 1;
var CLAIM_NOUN = "claim";
var CLAIM_MAX_HORIZON_DAYS = 365;
var ClaimUrn = ObjectUrn.refine((u) => parseUrn(u)?.kind === CLAIM_NOUN, "a claim's URN is urn:admetos:<app>:claim:<id>");
var AppIdentifier = z12.string().regex(/^[A-Za-z0-9._~-]{1,128}$/);
var isoTime2 = z12.string().datetime({ offset: true });
var MEASURE_DIRECTIONS = ["down", "up", "at_most", "at_least", "unchanged"];
var MeasureDirection = z12.enum(MEASURE_DIRECTIONS);
var ClaimCheck = z12.discriminatedUnion("kind", [
  z12.object({ kind: z12.literal("measure"), query: AppIdentifier, direction: MeasureDirection, threshold: z12.number().finite().optional(), baseline: z12.number().finite() }).refine((c) => (c.direction === "at_most" || c.direction === "at_least") === (c.threshold !== void 0), "threshold comes with at_most and at_least, and only with them"),
  z12.object({ kind: z12.literal("probe"), probe: AppIdentifier, version: AppIdentifier }),
  z12.object({
    kind: z12.literal("attest"),
    attester: z12.object({ kind: z12.enum(["person", "agent", "counterparty"]), id: z12.string().min(1).max(200).optional(), role: z12.string().min(1).max(64).optional() })
  }).refine((c) => c.attester.id !== void 0 || c.attester.role !== void 0, "name the attester or its role")
]);
var AgentType = z12.string().regex(/^[a-z][a-z0-9_-]{0,63}$/);
var Claimant = z12.object({ kind: z12.literal("agent"), id: AgentId, version: AppIdentifier.optional(), agentType: AgentType.optional() });
var ClaimCapability = z12.object({ app: Slug, tool: ToolName });
var Claim = z12.object({
  version: z12.literal(CLAIM_VERSION),
  id: ClaimUrn,
  /** The record the claim is about: a task, a deploy, a contact, a send. */
  subject: ObjectUrn,
  claimant: Claimant,
  /** Who the agent acted for, outermost first, as the call's policy request recorded it. */
  delegation: z12.array(DelegationHop).max(10).default([]),
  /** One line a person can read. */
  statement: z12.string().min(1).max(200),
  check: ClaimCheck,
  madeAt: isoTime2,
  dueAt: isoTime2,
  evidence: z12.array(Ref).max(MAX_LINKS).optional(),
  /** The call that did the work, when there was one: its trace and its policy receipt (ADR 0025). */
  traceId: TraceId.optional(),
  receiptId: z12.string().min(1).max(100).optional(),
  /** The tool the work went through, always one of the claiming app's own. */
  capability: ClaimCapability.optional()
}).refine((c) => c.subject !== c.id, { message: "a claim is about another record", path: ["subject"] }).refine((c) => c.capability === void 0 || parseUrn(c.id)?.app === c.capability.app, { message: "a claim's capability is a tool of the app that owns the claim", path: ["capability"] }).refine(
  (c) => {
    const horizon = Date.parse(c.dueAt) - Date.parse(c.madeAt);
    return horizon > 0 && horizon <= CLAIM_MAX_HORIZON_DAYS * 864e5;
  },
  { message: `dueAt is after madeAt, and at most ${CLAIM_MAX_HORIZON_DAYS} days after it`, path: ["dueAt"] }
);
var GRADER_KINDS = ["person", "agent", "probe", "counterparty"];
var Grader = z12.object({ kind: z12.enum(GRADER_KINDS), id: z12.string().min(1).max(200), version: AppIdentifier.optional(), agentType: AgentType.optional() }).refine((g) => g.agentType === void 0 || g.kind === "agent", { message: "only an agent grader has an agent type", path: ["agentType"] });
function inAnotherRole(claimant, grader) {
  if (grader.id === claimant.id) return false;
  if (!claimant.agentType || !grader.agentType) return null;
  return claimant.agentType !== grader.agentType;
}
var Verdict = z12.object({
  version: z12.literal(CLAIM_VERSION),
  claim: ClaimUrn,
  outcome: VerdictOutcome,
  grader: Grader,
  /** What the check read: the measured value or the probe's pass. Never payload content. */
  observed: z12.union([z12.number().finite(), z12.boolean()]).optional(),
  /** What the grader looked at, in any app. */
  evidence: z12.array(Ref).max(MAX_LINKS).default([]),
  at: isoTime2
}).refine((v) => v.outcome === "unevaluable" || v.observed !== void 0 || v.evidence.length > 0, {
  message: "a verdict that settles a claim shows what it saw: observed, or evidence",
  path: ["evidence"]
});
function verdictProblems(claim, verdict) {
  const problems = [];
  const g = verdict.grader;
  if (verdict.claim !== claim.id) problems.push(`verdict is for ${verdict.claim}, not ${claim.id}`);
  if (g.kind === "agent" && g.id === claim.claimant.id) problems.push("the claimant grades its own claim");
  else if (g.kind === "agent" && inAnotherRole(claim.claimant, g) === false) problems.push(`the grader is an agent in the claimant's own role (${g.agentType})`);
  if (claim.delegation.some((h) => h.id === g.id && h.kind !== "client")) problems.push("the grader is in the chain the claimant acted for");
  if (Date.parse(verdict.at) < Date.parse(claim.madeAt)) problems.push("verdict is older than the claim");
  const check = claim.check;
  if (check.kind === "probe" && (g.kind !== "probe" || g.id !== check.probe)) problems.push(`a probe claim is graded by its probe ${check.probe}`);
  if (check.kind === "measure" && g.kind !== "probe" && g.kind !== "person") problems.push("a measure claim is graded by the owning app's measurement or a person");
  if (check.kind === "attest") {
    const a = check.attester;
    if (g.kind !== a.kind && !(g.kind === "person" && a.kind === "agent")) problems.push(`an attest claim is graded by a ${a.kind}`);
    else if (a.id !== void 0 && g.id !== a.id) problems.push(`an attest claim is graded by ${a.id}`);
  }
  return problems;
}
function parseClaimEventType(type) {
  const m = /^com\.admetos\.([a-z][a-z0-9-]*)\.claim\.(made|graded)$/.exec(type);
  return m ? { app: m[1], verb: m[2] } : null;
}
var ClaimMadeData = EventObjectData.extend({ claim: Claim });
var ClaimGradedData = EventObjectData.extend({ claim: Claim, verdict: Verdict });
function claimEventProblems(raw) {
  const env = EventEnvelope.safeParse(raw);
  if (!env.success) return ["not a valid event envelope"];
  const e = env.data;
  const kind = parseClaimEventType(e.type);
  if (!kind) return [`${e.type} is not a claim event`];
  const data = (kind.verb === "made" ? ClaimMadeData : ClaimGradedData).safeParse(e.data);
  if (!data.success) return [`data is not a claim.${kind.verb} payload: ${data.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`];
  const problems = [];
  const { claim } = data.data;
  if (e.subject !== claim.id) problems.push(`subject is ${e.subject ?? "missing"}, not the claim's URN ${claim.id}`);
  if (parseUrn(claim.id)?.app !== kind.app) problems.push(`the claim ${claim.id} is not ${kind.app}'s`);
  const card = data.data.object;
  if (card && card.is !== "claim") problems.push(`data.object is a ${card.is} card, not a claim`);
  if (kind.verb === "graded") {
    const { verdict } = data.data;
    problems.push(...verdictProblems(claim, verdict));
    if (card?.is === "claim" && card.outcome !== verdict.outcome) problems.push("the card's outcome is not the verdict's");
  }
  return problems;
}

// platform/packages/contracts/src/outcomes.ts
import { z as z13 } from "zod";
var IndeterminateCall = z13.object({
  status: z13.literal("indeterminate"),
  /** The federated tool name, `<app>_<tool>`. */
  tool: z13.string(),
  /** The effect the installed declaration gives the tool; never `read`. */
  effect: PolicyEffect.exclude(["read"]),
  /** The same hash a policy request carries, so the call can be matched to its decision and receipt. */
  argumentsHash: Sha256Ref,
  traceId: TraceId
});

// platform/packages/sdk/src/auth.ts
import { jwtVerify } from "jose";

// platform/packages/sdk/src/jwks.ts
import { createRemoteJWKSet, customFetch, errors } from "jose";

// platform/packages/sdk/src/auth.ts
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
var RETIRING_KID = "conformance-retiring";
var TEST_ORG = { id: "org_test0001", slug: "test-org", name: "Test Org", role: "admin" };
function orgClaim(id, role) {
  return { id, slug: id.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, ""), name: "Conformance Workspace", role };
}
async function mockIssuer(issuer = ADMETOS_ISSUER) {
  const { privateKey, publicKey } = await generateKeyPair("ES256", { extractable: true });
  const retiring = await generateKeyPair("ES256", { extractable: true });
  const jwk = { ...await exportJWK(publicKey), kid: "conformance", alg: "ES256", use: "sig" };
  const retiringJwk = { ...await exportJWK(retiring.publicKey), kid: RETIRING_KID, alg: "ES256", use: "sig" };
  const publicJwks = { keys: [jwk, retiringJwk] };
  const jwksUrl = `${issuer}/.well-known/jwks.json`;
  return {
    issuer,
    publicJwks,
    jwks: createLocalJWKSet(publicJwks),
    retiringKid: RETIRING_KID,
    jwksFetch: async (input) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url !== jwksUrl) return new Response("not found", { status: 404 });
      return new Response(JSON.stringify(publicJwks), { headers: { "content-type": "application/jwk-set+json" } });
    },
    async accessToken(o) {
      const retire = o.kid === RETIRING_KID;
      if (o.kid !== void 0 && o.kid !== "conformance" && !retire) throw new Error(`the mock issuer has no key ${o.kid}`);
      const payload = {
        client_id: o.clientId ?? o.audience,
        scope: o.scope ?? "openid profile email"
      };
      if (o.org !== null) payload.org = o.org ?? TEST_ORG;
      if (o.act) payload.act = o.act;
      return new SignJWT(payload).setProtectedHeader({ alg: "ES256", kid: retire ? RETIRING_KID : "conformance", typ: o.typ ?? "at+jwt" }).setIssuer(o.issuer ?? issuer).setSubject(o.sub ?? "usr_test0001").setAudience(o.audience).setJti(crypto.randomUUID()).setIssuedAt().setExpirationTime(o.expiresIn ?? "5m").sign(retire ? retiring.privateKey : privateKey);
    },
    async agentToken(o) {
      const agent = o.agent ?? TEST_AGENT;
      const org = o.org === void 0 || o.org === TEST_ORG.id ? { ...TEST_ORG, role: AGENT_ROLE } : orgClaim(o.org, AGENT_ROLE);
      return new SignJWT({ client_id: "govern", app: "govern", scope: o.scope ?? "org:read", org, agent }).setProtectedHeader({ alg: "ES256", kid: "conformance", typ: "at+jwt" }).setIssuer(issuer).setSubject(agentSubject(agent.id)).setAudience(o.audience).setJti(crypto.randomUUID()).setIssuedAt().setExpirationTime(o.expiresIn ?? "5m").sign(privateKey);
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
var deliveredTraces = /* @__PURE__ */ new Set([DELIVERY_TRACE_ID]);
var isDeliveredTrace = (traceId) => traceId !== void 0 && deliveredTraces.has(traceId);
function deliveryTraceId(event) {
  const e = event !== null && typeof event === "object" ? event : {};
  const carried = parseTraceparent(typeof e.traceparent === "string" ? e.traceparent : void 0);
  if (carried) return carried.traceId;
  return freshTraceId(typeof e.id === "string" ? e.id : JSON.stringify(event));
}
function freshTraceId(key) {
  return `${stableHash(`conformance-trace:${key}`)}${stableHash(`conformance-span:${key}`)}`;
}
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
  const parts = filter.replace(/\.\*$/, "").split(".").map((p, i) => i === 2 && p === "*" ? "conformance" : p);
  const fill = ["com", "admetos", "conformance", "conformance", "conformance_probe"];
  const type = [...parts, ...fill.slice(parts.length)].join(".");
  return EVENT_TYPE_PATTERN.test(type) ? type : "com.admetos.conformance.task.created";
}
async function delivery(secret, event, opts = {}) {
  const body = JSON.stringify(event);
  const traceId = deliveryTraceId(event);
  deliveredTraces.add(traceId);
  return {
    body,
    headers: {
      "admetos-signature": await signWebhook(secret, body, opts.at ?? Math.floor(Date.now() / 1e3)),
      "content-type": "application/json",
      traceparent: `00-${traceId}-${DELIVERY_SPAN_ID}-01`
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
var ENDING_ORGS = {
  deleted: "org_conformance_deleted",
  uninstalled: "org_conformance_uninstalled",
  otherapp: "org_conformance_otherapp"
};
var REVOKED_AGENT = { id: "agt_conformance_revoked", name: "Revoked Agent" };
var GOVERN_AGENT_STATUS_CHANGED = "com.admetos.govern.agent.status_changed";
function accountsEvent(type, envelopeOrg, subject, data) {
  return createEvent({ source: "adm://accounts", type, subject, orgid: envelopeOrg, actortype: "system", actorid: "accounts", data });
}
var removed = (envelopeOrg, dataOrg, userId, role, reason = "removed") => accountsEvent(ACCOUNTS_EVENT_TYPES.memberRemoved, envelopeOrg, accountsUrn("person", userId), { org: dataOrg, memberId: `mem_${userId}`, userId, role, reason, by: reason === "left" ? userId : "usr_conformance_admin" });
var roleChanged = (envelopeOrg, dataOrg, userId, role, previousRole) => accountsEvent(ACCOUNTS_EVENT_TYPES.memberRoleChanged, envelopeOrg, accountsUrn("person", userId), { org: dataOrg, memberId: `mem_${userId}`, userId, role, previousRole, by: "usr_conformance_admin" });
var erased = (envelopeOrg, dataOrg, userId) => accountsEvent(ACCOUNTS_EVENT_TYPES.personErased, envelopeOrg, accountsUrn("person", userId), { org: dataOrg, userId, by: userId });
var orgDeleted = (envelopeOrg, dataOrg) => accountsEvent(ACCOUNTS_EVENT_TYPES.organizationDeleted, envelopeOrg, accountsUrn("organization", dataOrg), { org: dataOrg, by: "usr_conformance_owner" });
var installationRemoved = (envelopeOrg, dataOrg, appId) => {
  const installationId = `ins_conformance_${appId.replace(/[^A-Za-z0-9]/g, "_")}`;
  return accountsEvent(ACCOUNTS_EVENT_TYPES.installationRemoved, envelopeOrg, accountsUrn("installation", installationId), { org: dataOrg, appId, installationId, by: "usr_conformance_owner" });
};
var agentRevoked = (envelopeOrg, dataOrg, agentId) => accountsEvent(ACCOUNTS_EVENT_TYPES.agentRevoked, envelopeOrg, accountsUrn("agent", agentId), { org: dataOrg, agentId, by: "usr_conformance_operator" });
var governActive = (org, agentId) => createEvent({ source: "adm://govern", type: GOVERN_AGENT_STATUS_CHANGED, subject: `urn:admetos:govern:agent:${agentId}`, orgid: org, actortype: "system", actorid: "govern", data: { org, agentId, status: "active" } });
function holdsSessions(m) {
  if (m.auth.redirectUris.length || m.auth.native) return "signs people in with Admetos";
  return m.mcp ? "takes person tokens on its MCP endpoint" : null;
}
function holdsAgents(m) {
  if (m.auth.agents) return "accepts agent tokens (auth.agents)";
  const kinds = m.objects.filter((o) => o.is === "agent").map((o) => o.kind);
  return kinds.length ? `holds agents (objects ${kinds.join(", ")})` : null;
}
var ACCESS_WORDS = { session: "the person's session", person: "their person token", agent: "the agent's token" };
var accessWhere = (a, open) => Object.keys(ACCESS_WORDS).filter((k) => a[k] === open).map((k) => ACCESS_WORDS[k]);
var endingPrincipals = (key) => ({ org: ENDING_ORGS[key], userId: `usr_conformance_${key}`, agent: { id: `agt_conformance_${key}`, name: "Conformance Agent" } });
async function seedAccess(app, m, key) {
  const { org, userId, agent } = endingPrincipals(key);
  await app.members.seed({ org, userId, role: "admin", ...person(key) });
  if (m.auth.agents && app.acceptsAgentToken && app.seedAgent) await app.seedAgent(org, agent);
}
async function readAccess(app, iss, appId, m, key) {
  const { org, userId, agent } = endingPrincipals(key);
  const audience = appAudience(appId);
  const access = { session: await app.sessionLive(org, userId) };
  if (app.acceptsToken) access.person = await app.acceptsToken(await iss.accessToken({ audience, sub: userId, org: orgClaim(org, "admin") }));
  if (m.auth.agents && app.acceptsAgentToken) {
    const answer = await app.acceptsAgentToken(await iss.agentToken({ audience, org, agent }));
    access.agent = answer === true || answer === "agent";
  }
  return access;
}
function closedBefore(a, org, what) {
  const closed = accessWhere(a, false);
  if (!closed.length) return null;
  const how = [
    a.session ? null : "members.seed must sign the person in to the workspace it names, as sign-in does, and sessionLive must see that session",
    a.person === false ? `acceptsToken must accept a person token for ${org} once that person signed in` : null,
    a.agent === false ? "acceptsAgentToken must accept a Govern agent's token in that workspace (supply seedAgent when the app holds an agent only once it is registered)" : null
  ].filter(Boolean);
  return `before ${what} arrived, ${closed.join(" and ")} in ${org} did not open the app, so its end cannot be checked: ${how.join("; ")}`;
}
async function endsAccess(app, iss, appId, m, key, event, what) {
  const org = ENDING_ORGS[key];
  await seedAccess(app, m, key);
  const refused = closedBefore(await readAccess(app, iss, appId, m, key), org, what);
  if (refused) return refused;
  const problem = await deliverOk(app, event, what);
  if (problem) return problem;
  const open = accessWhere(await readAccess(app, iss, appId, m, key), true);
  return open.length ? `after ${what}, ${open.join(" and ")} in ${org} still opened the app; end every session and token the workspace holds` : null;
}
async function deliverOk(app, event, what) {
  const status = await deliver(app, event);
  return is2xx(status) ? null : `${what} got ${status}; the bus would retry it and then dead-letter it`;
}
var PEOPLE = {
  removed: ["Wilhelmina", "Ashcombe"],
  demoted: ["Bartholomew", "Fenwicke"],
  erased: ["Ysolde", "Brackenridge"],
  crossorg: ["Peregrine", "Holloway"],
  deleted: ["Theodora", "Quarrington"],
  uninstalled: ["Leopold", "Marchbanks"],
  otherapp: ["Cordelia", "Ravenscroft"]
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
var LIFECYCLE = [
  ACCOUNTS_EVENT_TYPES.memberRemoved,
  ACCOUNTS_EVENT_TYPES.memberRoleChanged,
  ACCOUNTS_EVENT_TYPES.personErased,
  ACCOUNTS_EVENT_TYPES.organizationDeleted,
  ACCOUNTS_EVENT_TYPES.installationRemoved,
  ACCOUNTS_EVENT_TYPES.agentRevoked
];
var ORG_END = [ACCOUNTS_EVENT_TYPES.organizationDeleted, ACCOUNTS_EVENT_TYPES.installationRemoved];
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
    async run(app, iss, appId, m) {
      const userId = "usr_conformance_crossorg";
      await app.members.seed({ org: TEST_ORG.id, userId, role: "admin", ...person("crossorg") });
      const agent = { id: "agt_conformance_crossorg", name: "Conformance Agent" };
      const agentCheck = m.auth.agents && app.acceptsAgentToken ? async () => {
        const answer = await app.acceptsAgentToken(await iss.agentToken({ audience: appAudience(appId), agent }));
        return answer === true || answer === "agent";
      } : void 0;
      if (agentCheck && app.seedAgent) await app.seedAgent(TEST_ORG.id, agent);
      const sessionBefore = app.sessionLive ? await app.sessionLive(TEST_ORG.id, userId) : false;
      const agentBefore = agentCheck ? await agentCheck() : false;
      const before = await domainState(app);
      const variants = [
        [TEST_ORG.id, OTHER_ORG_ID],
        [OTHER_ORG_ID, TEST_ORG.id]
      ];
      for (const [envelopeOrg, dataOrg] of variants) {
        if (subscribesTo(m, ACCOUNTS_EVENT_TYPES.memberRemoved)) await deliver(app, removed(envelopeOrg, dataOrg, userId, "admin"));
        if (subscribesTo(m, ACCOUNTS_EVENT_TYPES.memberRoleChanged)) await deliver(app, roleChanged(envelopeOrg, dataOrg, userId, "member", "admin"));
        if (subscribesTo(m, ACCOUNTS_EVENT_TYPES.personErased)) await deliver(app, erased(envelopeOrg, dataOrg, userId));
        if (subscribesTo(m, ACCOUNTS_EVENT_TYPES.organizationDeleted)) await deliver(app, orgDeleted(envelopeOrg, dataOrg));
        if (subscribesTo(m, ACCOUNTS_EVENT_TYPES.installationRemoved)) await deliver(app, installationRemoved(envelopeOrg, dataOrg, appId));
        if (subscribesTo(m, ACCOUNTS_EVENT_TYPES.agentRevoked)) await deliver(app, agentRevoked(envelopeOrg, dataOrg, agent.id));
      }
      const problems = [];
      const role = await app.members.role(TEST_ORG.id, userId);
      if (role !== "admin") problems.push(`the person's role became ${role}`);
      if (sessionBefore && !await app.sessionLive(TEST_ORG.id, userId)) problems.push("the person's session ended");
      if (agentBefore && !await agentCheck()) problems.push("an agent's token was refused");
      if (!sameState(before, await domainState(app))) problems.push(`the app's state changed${app.bookkeeping?.length ? ` outside bookkeeping (${app.bookkeeping.join(", ")})` : ""}`);
      return problems.length ? `a payload for another workspace was applied: ${problems.join("; ")}` : null;
    }
  },
  {
    // An app that signs people in holds their access to a workspace: it must hear when the workspace or its installation ends.
    id: "lifecycle.org-end-declared",
    needs: [],
    notFor: (m) => holdsSessions(m) ? null : "the app holds no Admetos sessions or person tokens",
    async run(_app, _iss, _appId, m) {
      const missing = ORG_END.filter((t) => !subscribesTo(m, t));
      if (!missing.length) return null;
      return `the app ${holdsSessions(m)}, so its sessions and tokens in a workspace must end with the workspace or its installation: add ${missing.join(" and ")} to events.subscribes and end that workspace's access on each`;
    }
  },
  {
    // An app that holds agents must stop one when Accounts revokes it, not when its token expires.
    id: "lifecycle.agent-revoked-declared",
    needs: [],
    notFor: (m) => holdsAgents(m) ? null : "the manifest declares no agents: no auth.agents and no object that is an agent",
    async run(_app, _iss, _appId, m) {
      if (subscribesTo(m, ACCOUNTS_EVENT_TYPES.agentRevoked)) return null;
      return `the app ${holdsAgents(m)}: add ${ACCOUNTS_EVENT_TYPES.agentRevoked} to events.subscribes and refuse the agent on it`;
    }
  },
  {
    // The workspace is gone: its sessions, person tokens and agent tokens are refused at once.
    id: "lifecycle.organization-deleted-ends-access",
    needs: ["receiveWebhook", "webhookSecret", "members", "sessionLive"],
    ...needsLifecycle(ACCOUNTS_EVENT_TYPES.organizationDeleted),
    run: (app, iss, appId, m) => endsAccess(app, iss, appId, m, "deleted", orgDeleted(ENDING_ORGS.deleted, ENDING_ORGS.deleted), "organization.deleted")
  },
  {
    // The app was removed from the workspace: the same, for its own appId.
    id: "lifecycle.installation-removed-ends-access",
    needs: ["receiveWebhook", "webhookSecret", "members", "sessionLive"],
    ...needsLifecycle(ACCOUNTS_EVENT_TYPES.installationRemoved),
    run: (app, iss, appId, m) => endsAccess(app, iss, appId, m, "uninstalled", installationRemoved(ENDING_ORGS.uninstalled, ENDING_ORGS.uninstalled, appId), `installation.removed for ${appId}`)
  },
  {
    // Another app's removal is about that app: nothing of this app's changes, an app id that merely starts with its own included.
    id: "lifecycle.other-app-removal-ignored",
    needs: ["receiveWebhook", "webhookSecret", "members", "sessionLive", "snapshot"],
    ...needsLifecycle(ACCOUNTS_EVENT_TYPES.installationRemoved),
    async run(app, iss, appId, m) {
      const org = ENDING_ORGS.otherapp;
      const others = ["conformance-other", `${appId}-legacy`];
      const what = `installation.removed for ${others.join(" and ")}`;
      await seedAccess(app, m, "otherapp");
      const refused = closedBefore(await readAccess(app, iss, appId, m, "otherapp"), org, what);
      if (refused) return refused;
      const before = await domainState(app);
      for (const other of others) {
        const problem = await deliverOk(app, installationRemoved(org, org, other), `installation.removed for ${other}`);
        if (problem) return problem;
      }
      const problems = [];
      const closed = accessWhere(await readAccess(app, iss, appId, m, "otherapp"), false);
      if (closed.length) problems.push(`${closed.join(" and ")} stopped opening the app`);
      if (!sameState(before, await domainState(app))) problems.push(`the app's state changed${app.bookkeeping?.length ? ` outside bookkeeping (${app.bookkeeping.join(", ")})` : ""}`);
      return problems.length ? `${what} was applied as if it were ${appId}'s: ${problems.join("; ")}; act only when data.appId is ${appId}` : null;
    }
  },
  {
    // Accounts' kill switch: the agent's tokens are refused at once, other agents keep working, and Govern
    // reporting it active again does not lift it (ADR 0020: only a block Govern's own status put on lifts).
    id: "lifecycle.agent-revoked-ends-access",
    needs: ["receiveWebhook", "webhookSecret", "acceptsAgentToken"],
    notFor: (m) => !subscribesTo(m, ACCOUNTS_EVENT_TYPES.agentRevoked) ? `the manifest does not subscribe to ${ACCOUNTS_EVENT_TYPES.agentRevoked}` : m.auth.agents ? null : "the manifest accepts no agent tokens (auth.agents), so there is no agent token to refuse",
    required: (m) => subscribesTo(m, ACCOUNTS_EVENT_TYPES.agentRevoked) && m.auth.agents ? `subscribes to ${ACCOUNTS_EVENT_TYPES.agentRevoked} and accepts agent tokens` : null,
    async run(app, iss, appId, m) {
      const audience = appAudience(appId);
      const accepted = async (agent) => {
        const answer = await app.acceptsAgentToken(await iss.agentToken({ audience, agent }));
        return answer === true || answer === "agent";
      };
      if (app.seedAgent) await app.seedAgent(TEST_ORG.id, REVOKED_AGENT);
      if (!await accepted(REVOKED_AGENT)) {
        return `a valid token for ${REVOKED_AGENT.id} was refused before agent.revoked arrived, so revocation cannot be checked: supply seedAgent when the app holds an agent only once it is registered`;
      }
      const problem = await deliverOk(app, agentRevoked(TEST_ORG.id, TEST_ORG.id, REVOKED_AGENT.id), "agent.revoked");
      if (problem) return problem;
      if (await accepted(REVOKED_AGENT)) return `after agent.revoked, ${REVOKED_AGENT.id}'s token was still accepted; refuse the agent at once, not when its token expires`;
      const problems = [];
      if (!await accepted()) problems.push(`after ${REVOKED_AGENT.id} was revoked, ${TEST_AGENT.id}'s token was refused; refuse the revoked agent alone`);
      if (subscribesTo(m, GOVERN_AGENT_STATUS_CHANGED)) {
        const p = await deliverOk(app, governActive(TEST_ORG.id, REVOKED_AGENT.id), "agent.status_changed to active");
        if (p) problems.push(p);
        else if (await accepted(REVOKED_AGENT)) problems.push(`Govern reporting ${REVOKED_AGENT.id} active lifted Accounts' revocation; lift only a block Govern's own status change put on (ADR 0020)`);
      }
      return problems.length ? problems.join("; ") : null;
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
    const org = bearerOrg(headers.authorization);
    const mine = subscriptions.filter((s) => s.org === org);
    if (id === void 0 && method === "GET")
      return { status: 200, json: { subscriptions: mine.map((s) => ({ id: s.id, filter: s.filter, endpoint: s.endpoint, createdAt: s.createdAt, status: "active", disabledAt: null, disabledReason: null })) } };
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
      subscriptions.push({ ...sub, org });
      secrets[sub.id] = secret;
      return { status: 201, json: { ...sub, secret } };
    }
    if (id !== void 0 && method === "DELETE") {
      const i = subscriptions.findIndex((s) => s.id === id && s.org === org);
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
var traceOf = (traceparent) => parseTraceparent(traceparent)?.traceId;
function windowOf(bus, attribute, trigger) {
  const own = traceOf(trigger?.traceparent);
  const earlier = (traceparent) => {
    const t = traceOf(traceparent);
    return t !== own && isDeliveredTrace(t);
  };
  const keep = (e) => attribute ? attribute(e, trigger) : !(earlier(e.traceparent) && e.causationid !== void 0 && e.causationid !== trigger?.id);
  const mine = (event) => {
    const e = EventEnvelope.safeParse(event);
    return !e.success || keep(e.data);
  };
  const sent = bus.sent.filter((s) => mine(s.event));
  const stored = bus.stored.filter(keep);
  const kept = new Set(sent.map((s) => s.request));
  const publishes = new Set(bus.sent.map((s) => s.request));
  const leftOut = attribute && trigger ? excludedTraces(bus, sent, stored, own) : /* @__PURE__ */ new Set();
  return {
    sent,
    stored,
    requests: bus.requests.filter((q, i) => {
      if (publishes.has(i)) return kept.has(i);
      const t = traceOf(q.headers.traceparent);
      return !(trigger && earlier(q.headers.traceparent)) && !(t !== void 0 && leftOut.has(t));
    }),
    ignored: bus.sent.length - sent.length
  };
}
function excludedTraces(bus, sent, stored, own) {
  const envelopeTrace = (event) => {
    const tp = event?.traceparent;
    return traceOf(typeof tp === "string" ? tp : void 0);
  };
  const tracesOf = (s) => [envelopeTrace(s.event), traceOf(bus.requests[s.request]?.headers.traceparent)];
  const counted = /* @__PURE__ */ new Set([own, ...sent.flatMap(tracesOf), ...stored.map((e) => traceOf(e.traceparent))]);
  const keptSent = new Set(sent);
  const keptStored = new Set(stored);
  const out = /* @__PURE__ */ new Set();
  const add = (t) => {
    if (t !== void 0 && !counted.has(t)) out.add(t);
  };
  for (const s of bus.sent) if (!keptSent.has(s)) tracesOf(s).forEach(add);
  for (const e of bus.stored) if (!keptStored.has(e)) add(traceOf(e.traceparent));
  return out;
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
    const traceparent = `00-${freshTraceId(`trigger:${e.id}`)}-${PUBLISHER_SPAN_ID}-01`;
    const parsed = EventEnvelope.safeParse({ ...e, hopcount: TRIGGER_HOP, correlationid: ORIGIN_ID, originchain: formatOriginChain(chain), causationid: "evt_conformance_relay", traceparent });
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
    if (!window.sent.length) return app.attribute ? `the app sent ${window.ignored} events while reacting, and attribute named none of them as the reaction` : `the app sent ${window.ignored} events while reacting, all on earlier deliveries' traces with other causes: none of them is the reaction`;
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
      const own = traceOf(r.trigger.traceparent);
      const problems = [];
      const continues = (tp) => {
        const t = parseTraceparent(tp);
        return t !== null && t.traceId === own && t.spanId !== DELIVERY_SPAN_ID && t.spanId !== PUBLISHER_SPAN_ID;
      };
      const which = (tp) => traceOf(tp) !== own && isDeliveredTrace(traceOf(tp)) ? `${tp} (an earlier delivery's trace)` : tp ?? "no traceparent";
      for (const q of r.window.requests) if (parseTraceparent(q.headers.traceparent) && !continues(q.headers.traceparent)) problems.push(`${q.method} ${q.url} carries ${which(q.headers.traceparent)}`);
      for (const e of r.window.stored) if (!continues(e.traceparent)) problems.push(`event ${e.type} carries ${which(e.traceparent)}`);
      return problems.length ? `not a new span of trace ${own}, the delivery's: ${problems.join("; ")}` : null;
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
      const reused = bus.requests.filter((q) => isDeliveredTrace(traceOf(q.headers.traceparent)));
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
var readsArguments = (m) => (m.mcp?.tools ?? []).filter((d) => declaredArguments(d).length > 0 || typeof d.compensation === "object" || d.observe !== void 0);
var RUNTIME_WORDS = [
  "deploy",
  "deploys",
  "deployment",
  "deployments",
  "redeploy",
  "rollback",
  "rollbacks",
  "migrate",
  "migration",
  "migrations",
  "infra",
  "infrastructure",
  "cluster",
  "clusters",
  "production",
  "prod",
  "staging"
];
function touchesRuntime(name) {
  const words = name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase().split(/[_.\-]+/);
  return words.some((w) => RUNTIME_WORDS.includes(w));
}
var typesOf = (p) => p && typeof p === "object" && p.type !== void 0 ? [p.type].flat() : null;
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
  },
  {
    // ADR 0025's production rule reads the environment a tool declares. A tool whose name says it acts on a
    // deployed runtime and declares none is the rule asleep: say production, staging or development, or name
    // the argument that picks one (frontier F1, ADR 0031).
    id: "policy.environment-declared",
    needs: [],
    notFor: noMcp,
    async run(_app, _iss, _appId, m) {
      const missing = (m.mcp?.tools ?? []).filter((d) => d.effect !== "read" && d.environment === void 0 && touchesRuntime(d.name)).map((d) => d.name);
      return missing.length ? `act on a deployed runtime but declare no environment: ${missing.join(", ")}` : null;
    }
  },
  {
    // A fact, a count, a target or a call template names arguments; each must be one the tool takes, and a
    // count must be read from an array or an integer. An inverse or observing call's parameters must be the
    // named tool's own.
    id: "policy.declarations-match-tools",
    needs: ["mcpTools"],
    notFor: (m) => noMcp(m) ?? (readsArguments(m).length ? null : "no declaration in mcp.tools reads an argument or names another tool"),
    required: (m) => m.mcp && readsArguments(m).length ? "declares tools that read arguments" : null,
    async run(app, _iss, _appId, m) {
      const tools = await listedTools(app);
      if (typeof tools === "string") return tools;
      const listed = new Map(tools.map((t) => [t.name, t]));
      const problems = [];
      for (const d of readsArguments(m)) {
        const tool = listed.get(d.name);
        if (!tool) {
          problems.push(`${d.name}: reads arguments but tools/list does not list it`);
          continue;
        }
        const props = tool.inputSchema?.properties ?? {};
        for (const { field: field2, argument } of declaredArguments(d)) {
          if (!Object.hasOwn(props, argument)) {
            problems.push(`${d.name}.${field2}: ${argument} is not an argument of ${d.name}`);
            continue;
          }
          const types = typesOf(props[argument]);
          if (field2.startsWith("cardinality.") && types && !types.some((t) => t === "array" || t === "integer")) problems.push(`${d.name}.${field2}: ${argument} is ${types.join(" or ")}, not an array or an integer`);
        }
        for (const f of d.facts ?? []) {
          const types = typesOf(props[f.argument]);
          if (!types || !Object.hasOwn(props, f.argument)) continue;
          const numeric = f.type === "count" || f.type === "amount";
          const fits = numeric ? types.includes("integer") || types.includes("number") : types.includes("string") || types.includes("array");
          if (!fits) problems.push(`${d.name}.facts.${f.name}: ${f.argument} is ${types.join(" or ")}, not ${numeric ? "an integer" : "a string or an array of them"}`);
        }
        for (const [field2, t] of [["compensation", d.compensation], ["observe", d.observe]]) {
          if (!t || typeof t !== "object") continue;
          const other = listed.get(t.tool);
          if (!other) {
            problems.push(`${d.name}.${field2}: tools/list does not list ${t.tool}`);
            continue;
          }
          const theirs = other.inputSchema?.properties ?? {};
          for (const param of Object.keys(t.arguments)) if (!Object.hasOwn(theirs, param)) problems.push(`${d.name}.${field2}: ${param} is not an argument of ${t.tool}`);
        }
      }
      return problems.length ? problems.join("; ") : null;
    }
  }
];

// platform/packages/conformance/src/index.ts
var RETIRED = ACCOUNTS_EVENT_TYPES.signingKeyRetired;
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
    // A key Accounts retired may be in the wrong hands. Its JWKS drops it at once, but a verifier's cached copy
    // still has it, so a product subscribed to signing_key.retired must refuse the kid when the event arrives.
    id: "token.retired-kid-refused",
    needs: ["acceptsToken", "receiveWebhook", "webhookSecret"],
    notFor: (m) => subscribesTo(m, RETIRED) ? null : `the manifest does not subscribe to ${RETIRED}`,
    async run(app, iss, appId) {
      const kid = iss.retiringKid;
      const audience = appAudience(appId);
      if (!await app.acceptsToken(await iss.accessToken({ audience, kid }))) {
        return `a valid token signed with ${kid}, a key the issuer publishes, was refused before signing_key.retired arrived, so its retirement cannot be checked: build the verifier on the issuer's JWKS (issuerKeys(iss.issuer, { fetch: iss.jwksFetch })), fresh for each run`;
      }
      const event = createEvent({ source: "adm://accounts", type: RETIRED, subject: accountsUrn("signing_key", kid), orgid: TEST_ORG.id, actortype: "system", actorid: "accounts", data: { kid } });
      const status = await deliver(app, event);
      if (!is2xx(status)) return `signing_key.retired got ${status}; the bus would retry it and then dead-letter it`;
      const problems = [];
      if (await app.acceptsToken(await iss.accessToken({ audience, kid }))) {
        problems.push(`a token signed with the retired ${kid} was still accepted, as a cached JWKS would have it; on signing_key.retired make the verifier forget the kid (forgetRetiredKey(event, verifier), @admetos/sdk/auth)`);
      }
      if (!await app.acceptsToken(await iss.accessToken({ audience }))) problems.push(`a token signed with the issuer's other key was refused after ${kid} was retired; refuse the retired kid alone`);
      return problems.length ? problems.join("; ") : null;
    }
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
    id: "claims.events-valid",
    needs: ["claimEvents"],
    notFor: (m) => publishedClaimTypes(m).length ? null : "the manifest publishes no claim events",
    required: (m) => publishedClaimTypes(m).length ? `publishes ${publishedClaimTypes(m).join(", ")}` : null,
    async run(app, _iss, _appId, m) {
      const events = await app.claimEvents();
      if (!events.length) return "claimEvents returned no events";
      const tools = new Set((m.mcp?.tools ?? []).map((t) => t.name));
      const undeclared = (e) => {
        const c = e?.data?.claim?.capability;
        return typeof c?.tool === "string" && !tools.has(c.tool) ? [`the claim's capability ${c.tool} is not a tool mcp.tools declares`] : [];
      };
      const problems = events.flatMap((e, i) => [...objectEventProblems(m, e), ...claimEventProblems(e), ...undeclared(e)].map((p) => `events[${i}]: ${p}`));
      const seen = new Set(events.map((e) => e?.type));
      const unseen = publishedClaimTypes(m).filter((t) => !seen.has(t));
      if (unseen.length) problems.push(`no event of ${unseen.join(", ")}`);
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
var publishedClaimTypes = (m) => m.events.publishes.map((p) => p.type).filter((t) => parseClaimEventType(t)?.app === m.id);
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
var TOKEN_RULES = [
  "token.valid-accepted",
  "token.expired-refused",
  "token.wrong-audience-refused",
  "token.wrong-issuer-refused",
  "token.missing-org-refused",
  "token.id-token-refused",
  "token.unsigned-refused",
  "token.missing-scope-refused",
  "token.agent-refused-for-people",
  "token.retired-kid-refused",
  "mcp.gateway-token-refused"
];
var AGENT_TOKEN_RULES = ["token.agent-valid-accepted", "token.agent-missing-scope-refused", "token.agent-person-token-refused"];
var SIGNATURE_RULES = [
  "webhook.signed-accepted",
  "webhook.unsigned-refused",
  "webhook.tampered-refused",
  "webhook.stale-refused",
  "webhook.bad-signature-refused",
  "webhook.replay-outside-window-refused"
];
var LIFECYCLE_RULES = [
  "lifecycle.member-removed-ends-access",
  "lifecycle.role-change-never-widens",
  "lifecycle.person-erased-replaces-names",
  "lifecycle.cross-org-ignored",
  "lifecycle.org-end-declared",
  "lifecycle.agent-revoked-declared",
  "lifecycle.organization-deleted-ends-access",
  "lifecycle.installation-removed-ends-access",
  "lifecycle.other-app-removal-ignored",
  "lifecycle.agent-revoked-ends-access"
];
var REACTION_RULES = ["events.idempotency-key-stable", "events.cause-carried", "events.hop-not-lowered", "trace.outbound-traceparent", "trace.inbound-continued"];
var POLICY_RULES = ["policy.tools-declared", "policy.irreversible-declared", "policy.spend-declared", "policy.environment-declared", "policy.declarations-match-tools"];
var RULE_GROUPS = { TOKEN_RULES, AGENT_TOKEN_RULES, SIGNATURE_RULES, LIFECYCLE_RULES, REACTION_RULES, POLICY_RULES };
function readNotApplicable(listed) {
  const rules = /* @__PURE__ */ new Map();
  const refused = [];
  for (const [key, reason] of Object.entries(listed)) {
    if (Object.hasOwn(RULE_GROUPS, key)) continue;
    if (key === "manifest.valid") refused.push({ key, detail: "named not applicable, but manifest.valid always runs" });
    else if (!RULE_IDS.includes(key)) refused.push({ key, detail: "named not applicable, but the suite has no rule or rule group with this name" });
    else rules.set(key, { reason });
  }
  for (const [key, reason] of Object.entries(listed)) {
    if (!Object.hasOwn(RULE_GROUPS, key)) continue;
    for (const id of RULE_GROUPS[key]) if (!rules.has(id)) rules.set(id, { reason, via: key });
  }
  return { rules, refused };
}
function expandNotApplicable(listed) {
  const { rules, refused } = readNotApplicable(listed);
  if (refused.length) throw new Error(`notApplicable: ${refused.map((r) => `${r.key}: ${r.detail}`).join("; ")}`);
  return Object.fromEntries(RULE_IDS.filter((id) => rules.has(id)).map((id) => [id, rules.get(id).reason]));
}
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
  const { rules: listed, refused } = readNotApplicable(app.notApplicable ?? {});
  for (const check of ALL_CHECKS) {
    const missing = check.needs.filter((k) => subject[k] === void 0);
    const promised = check.required?.(manifest.manifest) ?? null;
    const inapplicable = check.notFor?.(manifest.manifest) ?? null;
    const entry = listed.get(check.id);
    if (entry) {
      const { reason } = entry;
      const named = entry.via ? `named not applicable through ${entry.via}` : "named not applicable";
      if (typeof reason !== "string" || !reason.trim()) results.push({ id: check.id, ok: false, detail: `${named} with no reason; say why it does not apply` });
      else if (promised) results.push({ id: check.id, ok: false, detail: `${named} (${reason}), but the manifest ${promised}, so it applies` });
      else if (!missing.length && !inapplicable) results.push({ id: check.id, ok: false, detail: `${named} (${reason}), but every adapter it needs is supplied, so it would run: take it out of notApplicable` });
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
  for (const { key, detail } of refused) results.push({ id: key, ok: false, detail });
  return { ok: results.every((r) => r.ok), results };
}
function formatResults(results) {
  return results.map((r) => !r.ok ? `FAIL ${r.id}: ${r.detail ?? ""}` : r.notApplicable !== void 0 ? `n/a  ${r.id}: ${r.notApplicable}` : `ok   ${r.id}`).join("\n");
}
export {
  AGENT_TOKEN_RULES,
  DELIVERY_TRACEPARENT,
  ENDING_ORGS,
  ENVELOPE_TRACEPARENT,
  FAKE_TOKEN_TTL_SECONDS,
  GOVERN_AGENT_STATUS_CHANGED,
  LIFECYCLE_RULES,
  OTHER_ORG_ID,
  POLICY_RULES,
  REACTION_RULES,
  RETIRING_KID,
  REVOKED_AGENT,
  RULE_GROUPS,
  RULE_IDS,
  RUNTIME_WORDS,
  SIGNATURE_RULES,
  SIGNATURE_WINDOW_SECONDS,
  TEST_AGENT,
  TEST_ORG,
  TOKEN_RULES,
  byCausation,
  bySubject,
  expandNotApplicable,
  formatResults,
  grantedScopes,
  holdsAgents,
  holdsSessions,
  mockIssuer,
  objectEventProblems,
  orgClaim,
  recordingBus,
  runConformance,
  touchesRuntime,
  untracedRequests
};
