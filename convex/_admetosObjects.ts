import { ADMETOS_APP_ID } from "./_admetosBus";

// The Admetos shared model, the part Operate speaks. Pure, no Convex context.
//
// Every Operate record has one name outside Operate:
// `urn:admetos:operate:<kind>:<id>`, where kind is Operate's own noun (task,
// project, page, ...). The manifest (public/.well-known/admetos-app.json)
// declares which universal kind each noun IS and where a person opens one;
// events about a record carry its URN as `subject`, a small card as
// `data.object`, and its relations as `data.links`.
//
// The shapes are copied from @admetos/contracts (packages/contracts/src/
// objects.ts) rather than imported: Operate does not depend on the platform
// packages. tests/admetos-objects.test.ts pins the copy to the contract.

/** `OBJECT_URN_PATTERN` in @admetos/contracts. */
export const OBJECT_URN_PATTERN =
  /^urn:admetos:([a-z][a-z0-9-]*[a-z0-9]):([a-z][a-z0-9_]{0,39}):([A-Za-z0-9._~-]{1,128})$/;

export const UNIVERSAL_KINDS = [
  "person",
  "organization",
  "agent",
  "work",
  "document",
  "thread",
  "message",
  "meeting",
  "run",
  "file",
  "claim",
] as const;
export type UniversalKind = (typeof UNIVERSAL_KINDS)[number];

export const LINK_RELATIONS = [
  "from",
  "about",
  "part_of",
  "blocks",
  "mentions",
  "result_of",
  "same_as",
] as const;
export type LinkRelation = (typeof LINK_RELATIONS)[number];

export type Ref = { urn: string; is?: UniversalKind; title?: string };
export type Link = Ref & { rel: LinkRelation };

/** `MAX_LINKS` in @admetos/contracts. */
export const MAX_LINKS = 20;
const MAX_TITLE = 200;

/**
 * The cards Operate sends. A subset of the contract's ObjectCard union:
 * only the kinds Operate publishes events about.
 */
export type WorkState = "open" | "active" | "done" | "canceled";
export type ObjectCard =
  | { is: "work"; title: string; state: WorkState; due?: string; assignee?: Ref }
  | { is: "document"; title: string }
  | { is: "message"; title: string; author?: Ref; at?: string }
  | {
      // ADR 0055: what a source says about its agent, for the registry.
      is: "agent";
      title: string;
      status?: "active" | "paused" | "stopped";
      health?: "ok" | "degraded" | "failing" | "unknown";
      lastActiveAt?: string;
      platform?: string;
      spend?: { period: string; micros: number; currency: string };
    }
  | {
      // One run of a process (convex/processes.ts).
      is: "run";
      title: string;
      state: "queued" | "running" | "succeeded" | "failed" | "canceled";
    }
  | {
      is: "claim";
      title: string;
      state: "open" | "graded";
      due?: string;
      outcome?: "met" | "missed" | "refuted" | "unevaluable";
    };

/**
 * Operate's nouns in the shared model. One source of truth: the manifest's
 * `objects` must say exactly this (asserted in the objects test).
 */
export const OPERATE_OBJECTS = {
  task: "work",
  project: "work",
  page: "document",
  channel: "thread",
  comment: "message",
  agent: "agent",
  run: "run",
  question: "thread",
  decision: "document",
  // An agent's expectation on a decision (ADR 0030; _admetosClaims.ts).
  claim: "claim",
  // A process definition, and one run of it (src/lib/process.ts).
  process: "document",
  process_instance: "run",
  sprint: "work",
} as const satisfies Record<string, UniversalKind>;
export type OperateKind = keyof typeof OPERATE_OBJECTS;

export function operateUrn(kind: OperateKind, id: string): string {
  const urn = `urn:admetos:${ADMETOS_APP_ID}:${kind}:${id}`;
  if (!OBJECT_URN_PATTERN.test(urn)) {
    throw new Error(`cannot form an object urn from ${kind}/${id}`);
  }
  return urn;
}

/** A reference to an Operate record, with its universal kind filled in. */
export function operateRef(kind: OperateKind, id: string, title?: string): Ref {
  return {
    urn: operateUrn(kind, id),
    is: OPERATE_OBJECTS[kind],
    ...(title ? { title: clip(title) } : {}),
  };
}

export type ParsedUrn = { app: string; kind: string; id: string };

export function parseUrn(urn: unknown): ParsedUrn | null {
  if (typeof urn !== "string" || urn.length > 256) return null;
  const m = OBJECT_URN_PATTERN.exec(urn);
  return m ? { app: m[1]!, kind: m[2]!, id: m[3]! } : null;
}

export function clip(title: string, max = MAX_TITLE): string {
  const t = title.trim();
  return t.length > max ? t.slice(0, max) : t;
}

/** A status category, as a work card's state. */
export function workState(
  category: "open" | "in_progress" | "complete" | "closed" | undefined,
): WorkState {
  switch (category) {
    case "in_progress":
      return "active";
    case "complete":
      return "done";
    case "closed":
      return "canceled";
    default:
      return "open";
  }
}

/**
 * Reads a Link list from untrusted input (an inbound event, or a stored
 * row): drops anything malformed, keeps at most MAX_LINKS.
 */
export function readLinks(raw: unknown): Link[] {
  if (!Array.isArray(raw)) return [];
  const out: Link[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const l = item as Record<string, unknown>;
    if (!parseUrn(l.urn)) continue;
    if (!(LINK_RELATIONS as readonly unknown[]).includes(l.rel)) continue;
    const is = (UNIVERSAL_KINDS as readonly unknown[]).includes(l.is)
      ? (l.is as UniversalKind)
      : undefined;
    const title =
      typeof l.title === "string" && l.title.trim() ? clip(l.title) : undefined;
    out.push({
      rel: l.rel as LinkRelation,
      urn: l.urn as string,
      ...(is ? { is } : {}),
      ...(title ? { title } : {}),
    });
    if (out.length === MAX_LINKS) break;
  }
  return out;
}
