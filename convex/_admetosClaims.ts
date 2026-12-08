import { ADMETOS_APP_ID, isTraceId } from "./_admetosBus";
import { isReceiptId } from "./_admetosTrace";
import { OBJECT_URN_PATTERN, operateUrn } from "./_admetosObjects";

// Claims in the Admetos shared model (ADR 0030), the part Operate publishes.
// Pure: no Convex context.
//
// An agent that records an expectation on a decision (`record_expectation`,
// agentApi.planExpect) is making a claim: this number moves this way by this
// date. Calibration grades it (calibration.gradeDue). Both halves go out as
// `com.admetos.operate.claim.made` and `.claim.graded`, so the agent's track
// record lives where every app can read it.
//
// Four rules:
// - Only an agent's claim, and only one made through planExpect. A person
//   attaching an expectation (calibration.attach) is not a claimant: people
//   never get track records.
// - Only an agent Admetos knows (`agents.admetosAgentId`): the claimant is
//   named by its `agt_…` id. Any other agent's claim is graded in Operate as
//   before and never published.
// - Nothing a person or agent typed leaves. The statement is generated from
//   the direction, the threshold and the date; the query is named by the
//   decision that carries it. The note and the decision text stay here.
// - The claim is built once, when it is made, and stored on the expectation,
//   so the verdict is published against exactly the claim that went out.
//
// The shapes are copied from @admetos/contracts (packages/contracts/src/
// claims.ts) rather than imported; tests/admetos-claims.test.ts runs the
// vendored conformance kit's `claims.events-valid` rule over real envelopes.

export const CLAIM_VERSION = 1;
/** `CLAIM_MAX_HORIZON_DAYS` in @admetos/contracts. */
export const CLAIM_MAX_HORIZON_MS = 365 * 86_400_000;
/** The probe that grades an expectation: calibration's own measurement. */
export const CALIBRATION_PROBE = { kind: "probe", id: "operate-calibration", version: "1" } as const;
/** The tool claims are made through (`ClaimCapability`). */
export const EXPECTATION_TOOL = "record_expectation";

const AGENT_ID = /^agt_[A-Za-z0-9_]{8,64}$/;
const APP_IDENTIFIER = /^[A-Za-z0-9._~-]{1,128}$/;

export type MeasureDirection = "down" | "up" | "at_most" | "at_least" | "unchanged";
export type VerdictOutcome = "met" | "missed" | "unevaluable";

export type OperateClaim = {
  version: 1;
  id: string;
  subject: string;
  claimant: { kind: "agent"; id: string };
  delegation: [];
  statement: string;
  check: {
    kind: "measure";
    query: string;
    direction: MeasureDirection;
    threshold?: number;
    baseline: number;
  };
  madeAt: string;
  dueAt: string;
  traceId?: string;
  receiptId?: string;
  capability: { app: "operate"; tool: string };
};

export type OperateVerdict = {
  version: 1;
  claim: string;
  outcome: VerdictOutcome;
  grader: typeof CALIBRATION_PROBE;
  observed?: number;
  evidence: [];
  at: string;
};

function day(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function number(n: number): string {
  return Number.isInteger(n) ? String(n) : String(Math.round(n * 100) / 100);
}

/** One line a person can read, from the claim's own fields and nothing typed. */
export function claimStatement(
  direction: MeasureDirection,
  threshold: number | undefined,
  dueAt: number,
): string {
  const by = day(dueAt);
  switch (direction) {
    case "down":
      return `The decision's measure goes down by ${by}.`;
    case "up":
      return `The decision's measure goes up by ${by}.`;
    case "unchanged":
      return `The decision's measure is unchanged on ${by}.`;
    case "at_most":
      return `The decision's measure is at most ${number(threshold ?? 0)} on ${by}.`;
    case "at_least":
      return `The decision's measure is at least ${number(threshold ?? 0)} on ${by}.`;
  }
}

/**
 * The claim an agent makes by recording an expectation, or null when it
 * cannot be published: the agent is not one Admetos knows, the baseline could
 * not be read, or the horizon is past what the contract allows. A null claim
 * is still graded in Operate; it just never leaves.
 */
export function expectationClaim(e: {
  decisionId: string;
  admetosAgentId: string | undefined;
  direction: MeasureDirection;
  target: number | undefined;
  baseline: unknown;
  madeAt: number;
  dueAt: number;
  traceId?: string;
  /** The gateway's policy receipt for the call; a reference, never trusted. */
  receiptId?: string;
}): OperateClaim | null {
  if (!e.admetosAgentId || !AGENT_ID.test(e.admetosAgentId)) return null;
  if (typeof e.baseline !== "number" || !Number.isFinite(e.baseline)) return null;
  const horizon = e.dueAt - e.madeAt;
  if (!(horizon > 0 && horizon <= CLAIM_MAX_HORIZON_MS)) return null;
  const bounded = e.direction === "at_most" || e.direction === "at_least";
  const threshold = bounded ? (e.target ?? 0) : undefined;
  if (threshold !== undefined && !Number.isFinite(threshold)) return null;
  const local = `${e.decisionId}.${Math.floor(e.madeAt)}`;
  const query = `expectation.${e.decisionId}`;
  if (!APP_IDENTIFIER.test(local) || !APP_IDENTIFIER.test(query)) return null;
  return {
    version: CLAIM_VERSION,
    id: operateUrn("claim", local),
    subject: operateUrn("decision", e.decisionId),
    claimant: { kind: "agent", id: e.admetosAgentId },
    delegation: [],
    statement: claimStatement(e.direction, threshold, e.dueAt),
    check: {
      kind: "measure",
      query,
      direction: e.direction,
      ...(threshold !== undefined ? { threshold } : {}),
      baseline: e.baseline,
    },
    madeAt: new Date(e.madeAt).toISOString(),
    dueAt: new Date(e.dueAt).toISOString(),
    ...(e.traceId && isTraceId(e.traceId) ? { traceId: e.traceId } : {}),
    ...(isReceiptId(e.receiptId) ? { receiptId: e.receiptId } : {}),
    capability: { app: "operate", tool: EXPECTATION_TOOL },
  };
}

/**
 * Calibration's verdict on a claim. Graded by the measurement, never by the
 * agent: a measure claim is settled by the owning app's probe. An
 * unevaluable verdict carries no reading, because there was none.
 */
export function expectationVerdict(
  claim: OperateClaim,
  outcome: VerdictOutcome,
  observed: number | undefined,
  at: number,
): OperateVerdict {
  const read = outcome !== "unevaluable" && typeof observed === "number" && Number.isFinite(observed);
  return {
    version: CLAIM_VERSION,
    claim: claim.id,
    outcome: read || outcome === "unevaluable" ? outcome : "unevaluable",
    grader: CALIBRATION_PROBE,
    ...(read ? { observed } : {}),
    evidence: [],
    at: new Date(at).toISOString(),
  };
}

/** A stored claim read back, or null: only what this module wrote passes. */
export function readClaim(raw: unknown): OperateClaim | null {
  if (!raw || typeof raw !== "object") return null;
  const c = raw as Partial<OperateClaim>;
  if (c.version !== CLAIM_VERSION || typeof c.id !== "string" || typeof c.subject !== "string") return null;
  if (!c.claimant || c.claimant.kind !== "agent" || !AGENT_ID.test(c.claimant.id)) return null;
  if (!c.check || c.check.kind !== "measure" || typeof c.statement !== "string") return null;
  if (typeof c.madeAt !== "string" || typeof c.dueAt !== "string") return null;
  return c as OperateClaim;
}

// ── Corrections (Admetos ADR 0056) ──────────────────────────────────────
//
// A person undoing an Admetos agent's work grades it: a `claim.graded` whose
// verdict is `refuted`, about the claim every agent write implicitly makes
// ("this stands"). Copied from `correctionClaim` in @admetos/contracts
// (corrections.ts). Operate has two:
// - `reject`: a person retracts a plan decision an agent made.
// - `revert`: a person puts a task back to what it was before an agent's
//   change, when nothing else changed it since (tasks.revertAgentChange).
// The claim id comes from the kind and the work only, so correcting the same
// work the same way twice is one correction; the record also stamps the first
// correction (`correctedAt`), so it is published once.

export type CorrectionKind = "reject" | "revert";
/** `CORRECTION_WINDOW_DAYS` in @admetos/contracts. */
export const CORRECTION_WINDOW_MS = 30 * 86_400_000;

export type CorrectionClaim = Omit<OperateClaim, "check" | "capability"> & {
  check: { kind: "attest"; attester: { kind: "person"; role: "reviewer" } };
};
export type CorrectionVerdict = {
  version: 1;
  claim: string;
  outcome: "refuted";
  grader: { kind: "person"; id: string };
  observed: false;
  evidence: [];
  at: string;
};

const STATEMENTS: Record<CorrectionKind, string> = {
  revert: "The agent's change stands",
  reject: "The agent's decision is kept",
};

const ADMETOS_SUBJECT = /^usr_[A-Za-z0-9]{8,64}$/;

/**
 * Who graded a correction, as Admetos names a person (ADR 0061). `subject` is
 * the verified identity subject Operate stores as `users.clerkId`: a person
 * who signed in with Admetos is their `usr_` subject, the one name every
 * product grades them by; anyone else (a Clerk `user_` id, which can never
 * take that shape) is Operate's own member, `urn:admetos:operate:member:<id>`.
 * Null when neither can be formed, and then nothing is published.
 */
export function personGrader(subject: string): string | null {
  if (ADMETOS_SUBJECT.test(subject)) return subject;
  // A name for a person, not a record Operate opens, so it is not one of the manifest's objects.
  const urn = `urn:admetos:${ADMETOS_APP_ID}:member:${subject}`;
  return OBJECT_URN_PATTERN.test(urn) ? urn : null;
}

/**
 * The claim and refuting verdict of a correction, or null when it is not one
 * Operate may publish: an agent Admetos does not know, a work id too long to
 * name, a person with no grader name, or a correction outside the window.
 * `by` is the person's identity subject, mapped through `personGrader`:
 * never a name or an address.
 */
export function correctionClaim(c: {
  kind: CorrectionKind;
  work: { kind: "decision" | "task"; id: string };
  agent: string;
  workAt: number;
  at: number;
  by: string;
}): { claim: CorrectionClaim; verdict: CorrectionVerdict } | null {
  if (!AGENT_ID.test(c.agent)) return null;
  if (c.at < c.workAt || c.at > c.workAt + CORRECTION_WINDOW_MS) return null;
  const localId = `correction.${c.kind}.${c.work.kind}.${c.work.id}`;
  if (!APP_IDENTIFIER.test(localId)) return null;
  const grader = personGrader(c.by);
  if (!grader) return null;
  const id = operateUrn("claim", localId);
  return {
    claim: {
      version: CLAIM_VERSION,
      id,
      subject: operateUrn(c.work.kind, c.work.id),
      claimant: { kind: "agent", id: c.agent },
      delegation: [],
      statement: STATEMENTS[c.kind],
      check: { kind: "attest", attester: { kind: "person", role: "reviewer" } },
      madeAt: new Date(c.workAt).toISOString(),
      dueAt: new Date(c.workAt + CORRECTION_WINDOW_MS).toISOString(),
    },
    verdict: { version: CLAIM_VERSION, claim: id, outcome: "refuted", grader: { kind: "person", id: grader }, observed: false, evidence: [], at: new Date(c.at).toISOString() },
  };
}

/** A stored correction read back, or null: only what `correctionClaim` wrote passes. */
export function readCorrection(raw: unknown, verdict: unknown): { claim: CorrectionClaim; verdict: CorrectionVerdict } | null {
  if (!raw || typeof raw !== "object" || !verdict || typeof verdict !== "object") return null;
  const c = raw as Partial<CorrectionClaim>;
  const v = verdict as Partial<CorrectionVerdict>;
  if (c.version !== CLAIM_VERSION || typeof c.id !== "string" || !/^urn:admetos:operate:claim:correction\.(reject|revert)\./.test(c.id)) return null;
  if (!c.claimant || c.claimant.kind !== "agent" || !AGENT_ID.test(c.claimant.id)) return null;
  if (c.check?.kind !== "attest" || v.outcome !== "refuted" || v.claim !== c.id || v.grader?.kind !== "person") return null;
  return { claim: c as CorrectionClaim, verdict: v as CorrectionVerdict };
}
