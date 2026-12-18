import type { Doc } from "./_generated/dataModel";
import { DELIVERY_POLICY, publishVerdict } from "./_admetosOutbox";
import {
  operateRef,
  operateUrn,
  parseUrn,
  readLinks,
  workState,
  clip,
  MAX_LINKS,
  type Link,
  type ObjectCard,
} from "./_admetosObjects";
import { readClaim, readCorrection, type CorrectionClaim, type CorrectionVerdict, type OperateClaim, type OperateVerdict } from "./_admetosClaims";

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
// installation), so on its own the bus only accepts `actortype: system`
// with `actorid` = our app id. The Operate person or agent who caused the
// event travels in `data.actor`, as ids only. When the actor is an agent
// that called with its Admetos agent token, the publish attaches that token
// in the `admetos-agent-token` header and the envelope names the agent
// (`actortype: agent`, `actorid` = its `agt_…` id; Admetos ADR 0019).

/** Manifest id (public/.well-known/admetos-app.json). Namespace and actor. */
export const ADMETOS_APP_ID = "operate";
/** `EVENTS_AUDIENCE` in @admetos/contracts. */
export const EVENTS_AUDIENCE = "urn:admetos:events";
/** `AGENT_TOKEN_HEADER` in @admetos/contracts. */
export const AGENT_TOKEN_HEADER = "admetos-agent-token";

/**
 * The deliberate, small set Operate publishes, keyed by Operate's own event
 * type. Anything not here never leaves the deployment.
 */
export const ADMETOS_EVENT_TYPES: Readonly<Record<string, string>> = {
  "task.assigned": `com.admetos.${ADMETOS_APP_ID}.task.assigned`,
  "task.status_changed": `com.admetos.${ADMETOS_APP_ID}.task.status_changed`,
  "task.deleted": `com.admetos.${ADMETOS_APP_ID}.task.deleted`,
  "sprint.created": `com.admetos.${ADMETOS_APP_ID}.sprint.created`,
  "sprint.started": `com.admetos.${ADMETOS_APP_ID}.sprint.started`,
  "sprint.completed": `com.admetos.${ADMETOS_APP_ID}.sprint.completed`,
  "process_instance.canceled": `com.admetos.${ADMETOS_APP_ID}.process_instance.canceled`,
  "task.created": `com.admetos.${ADMETOS_APP_ID}.task.created`,
  "task.completed": `com.admetos.${ADMETOS_APP_ID}.task.completed`,
  // A person approved a gated task. Govern reads it as a vote on a held tool
  // call when the task came from one (Admetos ADR 0026).
  "task.approved": `com.admetos.${ADMETOS_APP_ID}.task.approved`,
  "comment.created": `com.admetos.${ADMETOS_APP_ID}.comment.created`,
  "question.decided": `com.admetos.${ADMETOS_APP_ID}.question.decided`,
  // An agent's expectation on a decision, and calibration's verdict on it
  // (ADR 0030; convex/_admetosClaims.ts). Only claims an agent Admetos knows
  // made through planExpect are ever emitted under these types.
  "claim.made": `com.admetos.${ADMETOS_APP_ID}.claim.made`,
  "claim.graded": `com.admetos.${ADMETOS_APP_ID}.claim.graded`,
  // Operate's agents, for the Admetos agent registry (ADR 0055): one record
  // per agent, its card refreshed when it is made, paused, resumed, stopped
  // or first connects, and a tombstone when a person removes it.
  "agent.created": `com.admetos.${ADMETOS_APP_ID}.agent.created`,
  "agent.connected": `com.admetos.${ADMETOS_APP_ID}.agent.updated`,
  "agent.paused": `com.admetos.${ADMETOS_APP_ID}.agent.updated`,
  "agent.resumed": `com.admetos.${ADMETOS_APP_ID}.agent.updated`,
  "agent.stopped": `com.admetos.${ADMETOS_APP_ID}.agent.updated`,
  "agent.removed": `com.admetos.${ADMETOS_APP_ID}.agent.deleted`,
  // A process run started, and its last step finished (convex/processes.ts).
  "process_instance.started": `com.admetos.${ADMETOS_APP_ID}.process_instance.started`,
  "process_instance.completed": `com.admetos.${ADMETOS_APP_ID}.process_instance.completed`,
};

/** Operate event types that describe one of its agents. */
export const AGENT_EVENT_TYPES = new Set(
  Object.keys(ADMETOS_EVENT_TYPES).filter((t) => t.startsWith("agent.")),
);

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
 * What the action read about the record when it published, beyond the event
 * row itself (convex/admetosBus.ts `_event`). Every field is optional: the
 * record may have been deleted between the change and the publish, and the
 * envelope must still go out, just with less on its card.
 */
export type BusFacts = {
  task?: {
    category?: "open" | "in_progress" | "complete" | "closed";
    dueDate?: number;
    /** The project the task's list sits in, when it sits in one. */
    projectId?: string;
    /** First assignee, when that assignee is an agent. People are never named. */
    agentAssigneeId?: string;
    /** Where the task came from in another app (inbound action items). */
    sourceLinks?: unknown;
  };
  /** For a comment on a task: that task's title, the one title allowed out. */
  parentTaskTitle?: string;
  /**
   * For an agent event: the agent as it is when the action publishes
   * (ADR 0055). Absent when it has been removed since.
   */
  agent?: {
    status: "active" | "paused";
    /** A person pulled a stop that has not been cleared. */
    stopped: boolean;
    lastSeenAt?: number;
    /** Its Govern id, when Govern vouches for it. */
    admetosAgentId?: string;
    /** Outcomes of its latest runs, newest first. */
    recentRuns: ("running" | "succeeded" | "failed" | "abandoned")[];
    /** What its runs cost this calendar month (UTC), in micro-dollars, as the runtime reported it. */
    monthSpendMicros: number;
    /** That month, `YYYY-MM`. */
    period: string;
  };
};

/**
 * An agent's health, from its runs: the source's own judgement that the
 * registry shows as given. Failing when its last three runs failed or were
 * abandoned, degraded when any of its last five did, unknown with no runs.
 */
export function agentHealth(
  runs: readonly ("running" | "succeeded" | "failed" | "abandoned")[],
): "ok" | "degraded" | "failing" | "unknown" {
  const done = runs.filter((r) => r !== "running");
  if (done.length === 0) return "unknown";
  const bad = (r: string) => r === "failed" || r === "abandoned";
  if (done.length >= 3 && done.slice(0, 3).every(bad)) return "failing";
  return done.slice(0, 5).some(bad) ? "degraded" : "ok";
}

function agentCard(row: BusEventRow, facts: BusFacts): ObjectCard {
  const a = facts.agent;
  // Removed, or gone before the publish: the record is over.
  const status =
    row.type === "agent.removed" || !a
      ? "stopped"
      : a.status === "paused" || a.stopped
        ? "paused"
        : "active";
  return {
    is: "agent",
    // An agent's name is the one name that leaves: it is what the workspace
    // calls a principal, not a person's data (ADR 0055).
    title: clip(row.entityTitle || "Agent"),
    status,
    // It runs wherever its runtime is and reaches Operate over MCP.
    platform: "mcp",
    ...(a ? { health: agentHealth(a.recentRuns) } : {}),
    ...(a?.lastSeenAt ? { lastActiveAt: new Date(a.lastSeenAt).toISOString() } : {}),
    ...(a && a.monthSpendMicros > 0
      ? { spend: { period: a.period, micros: a.monthSpendMicros, currency: "USD" } }
      : {}),
  };
}

const MESSAGE_PARENTS = {
  task: "task",
  page: "page",
  channel: "channel",
} as const;

/**
 * A link from another app, as Operate republishes it: the urn and kind
 * always, the title only when it names a piece of work (the payload rule is
 * ids plus a task title, and that holds for titles Operate repeats too).
 */
function republished(link: Link): Link {
  const { title, ...rest } = link;
  return rest.is === "work" && title ? { ...rest, title } : rest;
}

function taskCard(row: BusEventRow, facts: BusFacts): ObjectCard {
  const t = facts.task;
  const category =
    t?.category ?? (row.type === "task.completed" ? "complete" : undefined);
  let state = workState(category);
  // The event says it was completed; a task reopened since still was.
  if (row.type === "task.completed" && state !== "done" && state !== "canceled") {
    state = "done";
  }
  return {
    is: "work",
    title: clip(row.entityTitle || "Untitled task"),
    state,
    ...(t?.dueDate !== undefined && Number.isFinite(t.dueDate)
      ? { due: new Date(t.dueDate).toISOString() }
      : {}),
    ...(t?.agentAssigneeId
      ? { assignee: operateRef("agent", t.agentAssigneeId) }
      : {}),
  };
}

/** The envelope subject, card and links for one event. Null: not publishable. */
export function busObject(
  row: BusEventRow,
  facts: BusFacts = {},
): { subject: string; object: ObjectCard; links: Link[] } | null {
  switch (row.type) {
    case "task.deleted":
      return {
        subject: operateUrn("task", row.entityId),
        object: { is: "work", title: "Deleted task", state: "canceled" },
        links: [],
      };
    case "task.assigned":
    case "task.status_changed": {
      const category = (row.payload as { statusCategory?: unknown } | null)?.statusCategory;
      const state = category === "open" || category === "closed" ||
        category === "in_progress" || category === "complete" ? workState(category) : "open";
      return {
        subject: operateUrn("task", row.entityId),
        object: { is: "work", title: clip(row.entityTitle || "Task"), state },
        links: [],
      };
    }
    case "sprint.created":
    case "sprint.started":
    case "sprint.completed":
      return {
        subject: operateUrn("sprint", row.entityId),
        object: {
          is: "work",
          title: clip(row.entityTitle || "Sprint"),
          state: row.type === "sprint.completed" ? "done" : row.type === "sprint.started" ? "active" : "open",
        },
        links: [],
      };
    case "task.created":
    case "task.completed":
    case "task.approved": {
      const links: Link[] = [];
      if (facts.task?.projectId) {
        links.push({ rel: "part_of", ...operateRef("project", facts.task.projectId) });
      }
      for (const l of readLinks(facts.task?.sourceLinks)) links.push(republished(l));
      return {
        subject: operateUrn("task", row.entityId),
        object: taskCard(row, facts),
        links: links.slice(0, MAX_LINKS),
      };
    }
    case "comment.created": {
      const p =
        row.payload && typeof row.payload === "object"
          ? (row.payload as Record<string, unknown>)
          : {};
      const parentType = str(p.parentType);
      const parentId = str(p.parentId);
      const links: Link[] = [];
      if (parentType && parentId && parentType in MESSAGE_PARENTS) {
        const kind = MESSAGE_PARENTS[parentType as keyof typeof MESSAGE_PARENTS];
        links.push({
          rel: "part_of",
          ...operateRef(kind, parentId, kind === "task" ? facts.parentTaskTitle : undefined),
        });
      }
      return {
        subject: operateUrn("comment", row.entityId),
        // A comment's words never leave: the card says what it is, not what it says.
        object: {
          is: "message",
          title: "Comment",
          ...(row.actorType === "agent"
            ? { author: operateRef("agent", row.actorId) }
            : {}),
          at: new Date(row.createdAt).toISOString(),
        },
        links,
      };
    }
    case "question.decided": {
      const p =
        row.payload && typeof row.payload === "object"
          ? (row.payload as Record<string, unknown>)
          : {};
      const decisionId = str(p.decisionId);
      const questionId = str(p.questionId);
      if (!decisionId || !questionId) return null;
      return {
        subject: operateUrn("decision", decisionId),
        // The decision's text is the team's deliberation: it stays in Operate.
        object: { is: "document", title: "Decision" },
        links: [
          { rel: "about", ...operateRef("question", questionId) },
          { rel: "part_of", ...operateRef("project", row.entityId) },
        ],
      };
    }
    case "agent.created":
    case "agent.connected":
    case "agent.paused":
    case "agent.resumed":
    case "agent.stopped":
    case "agent.removed": {
      const govern = facts.agent?.admetosAgentId;
      return {
        subject: operateUrn("agent", row.entityId),
        object: agentCard(row, facts),
        // The same agent as Govern's record, when Govern vouches for it:
        // what lets the registry show the two as one.
        links:
          govern && /^agt_[A-Za-z0-9]+$/.test(govern)
            ? [{ rel: "same_as", urn: `urn:admetos:govern:agent:${govern}`, is: "agent" }]
            : [],
      };
    }
    case "process_instance.started":
    case "process_instance.canceled":
    case "process_instance.completed": {
      const p =
        row.payload && typeof row.payload === "object"
          ? (row.payload as Record<string, unknown>)
          : {};
      const processId = str(p.processId);
      if (!processId) return null;
      const links: Link[] = [{ rel: "part_of", ...operateRef("process", processId) }];
      // The Pipes system the process came from: a link only, as stored.
      const source = str(p.sourceUrn);
      if (source && parseUrn(source)?.app === "pipes") links.push({ rel: "from", urn: source });
      return {
        subject: operateUrn("process_instance", row.entityId),
        object: {
          is: "run",
          title: clip(row.entityTitle || "Process run"),
          state: row.type === "process_instance.canceled" ? "canceled" :
            row.type === "process_instance.completed" ? "succeeded" : "running",
        },
        links,
      };
    }
    case "claim.made":
    case "claim.graded": {
      const c = claimPayload(row);
      if (!c) return null;
      return {
        subject: c.claim.id,
        // The title is the generated statement, never anything typed.
        object: {
          is: "claim",
          title: clip(c.claim.statement),
          due: c.claim.dueAt,
          ...(c.verdict ? { state: "graded", outcome: c.verdict.outcome } : { state: "open" }),
        },
        links: [
          { rel: "about", ...operateRef(c.about.kind, c.about.id) },
          // A decision's claim is filed under its project (the event's entity); a task's is about the task alone.
          ...(c.about.kind === "decision" ? [{ rel: "part_of" as const, ...operateRef("project", row.entityId) }] : []),
        ],
      };
    }
    default:
      return null;
  }
}

/** A claim event's stored payload, or null when it is not one this app wrote. */
function claimPayload(
  row: BusEventRow,
): { about: { kind: "decision" | "task"; id: string }; claim: OperateClaim | CorrectionClaim; verdict?: OperateVerdict | CorrectionVerdict } | null {
  const p =
    row.payload && typeof row.payload === "object"
      ? (row.payload as Record<string, unknown>)
      : {};
  // A correction (ADR 0056): about the agent's own work, a decision or a task.
  const work = p.work as { kind?: unknown; id?: unknown } | undefined;
  if (row.type === "claim.graded" && work && (work.kind === "decision" || work.kind === "task") && str(work.id)) {
    const c = readCorrection(p.claim, p.verdict);
    return c ? { about: { kind: work.kind, id: str(work.id)! }, ...c } : null;
  }
  const decisionId = str(p.decisionId);
  const claim = readClaim(p.claim);
  if (!decisionId || !claim) return null;
  if (row.type === "claim.made") return { about: { kind: "decision", id: decisionId }, claim };
  const verdict = p.verdict as OperateVerdict | undefined;
  if (!verdict || typeof verdict !== "object" || verdict.claim !== claim.id) return null;
  return { about: { kind: "decision", id: decisionId }, claim, verdict };
}

/**
 * What goes out, and nothing more: ids, plus a task's title. Never comment
 * bodies or snippets, names, emails, descriptions or custom field values.
 * The Operate actor (person or agent) is an id and a kind; consumers that
 * want more ask Operate, which checks access. The shared-model card and
 * links (busObject) follow the same rule.
 */
export function busData(
  row: BusEventRow,
  facts: BusFacts = {},
): Record<string, unknown> | null {
  const shared = busObject(row, facts);
  if (!shared) return null;
  const actor = { type: row.actorType, id: row.actorId };
  const base = {
    workspaceId: row.scopeId,
    ...(row.listId ? { listId: row.listId } : {}),
    actor,
    object: shared.object,
    ...(shared.links.length ? { links: shared.links } : {}),
  };
  switch (row.type) {
    case "task.assigned":
    case "task.status_changed":
    case "task.deleted":
      return { schemaVersion: 1, taskId: row.entityId, ...base };
    case "sprint.created":
    case "sprint.started":
    case "sprint.completed":
      return { schemaVersion: 1, sprintId: row.entityId, ...base };
    case "task.created":
    case "task.completed":
    case "task.approved":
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
    case "question.decided": {
      const p = row.payload as Record<string, unknown>;
      return {
        decisionId: str(p.decisionId),
        questionId: str(p.questionId),
        projectId: row.entityId,
        ...base,
      };
    }
    case "agent.created":
    case "agent.connected":
    case "agent.paused":
    case "agent.resumed":
    case "agent.stopped":
    case "agent.removed":
      return { agentId: row.entityId, ...base };
    case "process_instance.started":
    case "process_instance.canceled":
    case "process_instance.completed": {
      const p = row.payload as Record<string, unknown>;
      return {
        ...(row.type === "process_instance.canceled" ? { schemaVersion: 1 } : {}),
        instanceId: row.entityId,
        processId: str(p.processId),
        ...(typeof p.steps === "number" ? { steps: p.steps } : {}),
        ...(str(p.sourceVersion) ? { sourceVersion: str(p.sourceVersion) } : {}),
        ...base,
      };
    }
    case "claim.made":
    case "claim.graded": {
      // ClaimMadeData / ClaimGradedData: the claim whole, and the verdict.
      const c = claimPayload(row)!;
      return {
        ...base,
        claim: c.claim,
        ...(c.verdict ? { verdict: c.verdict } : {}),
      };
    }
    default:
      return null;
  }
}

/**
 * Null when the event is not one Operate publishes. `agent` names the
 * Admetos agent whose token the publish attaches; it is used only when the
 * event's own actor is an agent.
 */
export async function buildEnvelope(
  row: BusEventRow,
  orgId: string,
  facts: BusFacts = {},
  agent?: { admetosAgentId: string },
): Promise<AdmetosEnvelope | null> {
  const type = ADMETOS_EVENT_TYPES[row.type];
  if (!type || row.scopeType !== "workspace") return null;
  const shared = busObject(row, facts);
  const data = busData(row, facts);
  if (!shared || !data) return null;
  return {
    specversion: "1.0",
    id: await busEventId(row.createdAt, row._id),
    source: `adm://${ADMETOS_APP_ID}`,
    type,
    time: new Date(row.createdAt).toISOString(),
    subject: shared.subject,
    datacontenttype: "application/json",
    data,
    orgid: orgId,
    ...(agent && row.actorType === "agent"
      ? { actortype: "agent" as const, actorid: agent.admetosAgentId }
      : { actortype: "system" as const, actorid: ADMETOS_APP_ID }),
  };
}

// ── Machine token + publish ──────────────────────────────────────────────

export type PublishOutcome =
  | { kind: "published" }
  /** Permanent: never retried; the outbox keeps it as a dead letter. */
  | { kind: "dropped"; reason: string; status?: number }
  /** Transient: worth another attempt later. */
  | { kind: "retry"; reason: string; status?: number };

type CachedToken = { token: string; expiresAt: number };

/** Refresh this long before a token expires, so one never dies mid-request. */
export const TOKEN_REFRESH_MARGIN_MS = 30_000;
/** How long an installation refusal is remembered before asking again. */
export const REFUSAL_TTL_MS = 5 * 60_000;
const TIMEOUT_MS = DELIVERY_POLICY.callTimeoutMs;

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
  /** W3C trace id shared by every call one attempt makes; minted if absent. */
  traceId?: string;
};

function randomHex(bytes: number): string {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return Array.from(buf, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** A fresh W3C trace id (32 hex). */
export function newTraceId(): string {
  return randomHex(16);
}

/**
 * A W3C `traceparent` for one outbound call in a trace: version 00, a fresh
 * span id per call, sampled. Admetos logs it beside its own request id, so a
 * dropped event here can be found on the other side of the wire.
 */
export function traceparent(traceId: string): string {
  return `00-${traceId}-${randomHex(8)}-01`;
}

const TRACEPARENT =
  /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})(-.*)?$/;

/** A W3C trace id Operate will carry: 32 lowercase hex, not all zeros. */
export function isTraceId(value: string): boolean {
  return /^[0-9a-f]{32}$/.test(value) && !/^0+$/.test(value);
}

/**
 * The trace a request from Admetos continues. A valid incoming
 * `traceparent` keeps its trace id, and Operate's work on the request is a
 * child span of the caller's (`parentSpanId`). Absent or malformed (bad
 * shape, version ff, an all-zero id, version 00 with trailing fields), a
 * new trace starts. `traceparent` is what to hand on for Operate's span.
 */
export function continueTrace(header: string | null | undefined): {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  traceparent: string;
} {
  const spanId = randomHex(8);
  const m = TRACEPARENT.exec((header ?? "").trim());
  const valid =
    m !== null &&
    m[1] !== "ff" &&
    !(m[1] === "00" && m[5] !== undefined) &&
    isTraceId(m[2]) &&
    !/^0+$/.test(m[3]);
  const traceId = valid ? m[2] : newTraceId();
  return {
    traceId,
    spanId,
    ...(valid ? { parentSpanId: m[3] } : {}),
    traceparent: `00-${traceId}-${spanId}-01`,
  };
}

/**
 * The one log line for a request to or from Admetos:
 * `admetos: <METHOD> <path> trace=<id> -> <status>`. Outbound calls log
 * Admetos's path, requests Admetos makes here log Operate's.
 */
export function logAdmetosRequest(
  method: string,
  path: string,
  traceId: string,
  status: number | "failed",
): void {
  console.log(`admetos: ${method} ${path} trace=${traceId} -> ${status}`);
}

/**
 * Every outbound call to Admetos goes through here: a deadline, a
 * `traceparent`, and one log line naming the call, its trace and its answer.
 */
export async function admetosFetch(
  doFetch: typeof fetch,
  url: string,
  init: RequestInit,
  traceId: string,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  const method = init.method ?? "GET";
  const path = new URL(url).pathname;
  try {
    const res = await doFetch(url, {
      ...init,
      headers: { ...(init.headers as Record<string, string>), traceparent: traceparent(traceId) },
      signal: controller.signal,
    });
    logAdmetosRequest(method, path, traceId, res.status);
    return res;
  } catch (err) {
    logAdmetosRequest(method, path, traceId, "failed");
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/** RFC 6749 2.3.1: form-encode each part before Basic encoding. */
export function basicAuth(clientId: string, clientSecret: string): string {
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
  const traceId = deps.traceId ?? newTraceId();

  const body = new URLSearchParams({
    grant_type: "client_credentials",
    org: orgId,
    resource: EVENTS_AUDIENCE,
    scope,
  });
  let res: Response;
  try {
    res = await admetosFetch(deps.fetch, `${cfg.issuer}/oauth2/token`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
        authorization: basicAuth(cfg.clientId, cfg.clientSecret),
      },
      body: body.toString(),
    }, traceId);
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

/**
 * One attempt. The caller owns retry scheduling. `agentToken` is the agent's
 * own Admetos token, attached unchanged for an `actortype: agent` envelope
 * and sent on this one request only.
 */
export async function publishToBus(
  envelope: AdmetosEnvelope,
  cfg: AdmetosBusConfig,
  deps: PublishDeps,
  agentToken?: string,
): Promise<PublishOutcome> {
  if (agentToken !== undefined && (!agentToken || envelope.actortype !== "agent")) {
    return { kind: "dropped", reason: "agent token without an agent actor" };
  }
  const traced = { ...deps, traceId: deps.traceId ?? newTraceId() };
  const tok = await machineToken(cfg, envelope.orgid, traced);
  if (!tok.ok) return tok.outcome;

  let res: Response;
  try {
    res = await admetosFetch(deps.fetch, `${cfg.eventsUrl}/v1/events`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${tok.token}`,
        "content-type": "application/json",
        ...(agentToken ? { [AGENT_TOKEN_HEADER]: agentToken } : {}),
      },
      body: JSON.stringify({ events: [envelope] }),
    }, traced.traceId);
  } catch (err) {
    return {
      kind: "retry",
      reason: `bus unreachable: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  // One reading of the bus's answer for every product (`publishVerdict`,
  // Admetos ADR 0060). A refusal's reason names the status and the bus's
  // error code, never the body, because it is kept on a dead letter.
  const body = (await res.json().catch(() => undefined)) as unknown;
  const verdict = publishVerdict(res.status, body);
  if (verdict === "published") return { kind: "published" };
  if (res.status === 401) {
    // Expired or revoked under us: mint a fresh one next attempt.
    deps.cache.evict(busTokenKey(cfg, envelope.orgid, "events:publish"));
  }
  const code =
    body && typeof body === "object" && typeof (body as { code?: unknown }).code === "string"
      ? ` ${String((body as { code: string }).code).slice(0, 64)}`
      : "";
  const reason = `bus HTTP ${res.status}${code}`;
  return verdict === "retry"
    ? { kind: "retry", reason, status: res.status }
    : { kind: "dropped", reason, status: res.status };
}
