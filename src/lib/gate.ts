// A gate: something that must be true before a piece of work moves on.
//
// Operate already had several of these, each written on its own: a task's
// approval gate (one approver, or several under Admetos ADR 0026), the record
// of a tool call Govern held, an agent's completion kept for consent. Every one
// restated the same asymmetry ("an agent cannot approve its own work") in its
// own words. This is the one shape they share, and the shape the new ones
// (Definition of Done on a status, a stage boundary, a change approval) are
// built on.
//
// A gate has criteria, evidence, deciders and a verdict. Pure, so the backend
// that enforces it, the task page that draws it and an agent reading it over
// MCP all run the same derivation and cannot disagree about whether it is
// passed.
//
// Four rules hold everywhere, and the tests are written against them:
//
//   1. **An agent claims and never verifies.** Not its own evidence, not
//      anybody else's, and it never votes.
//   2. **A person never verifies what they claimed.** A vote is the one thing a
//      person both makes and counts, because a vote is the act, not a claim
//      about the world.
//   3. **Evidence from a source is verified only by that source.** A person
//      cannot mark a check run green.
//   4. **A waiver never changes a result.** Going past an unmet criterion is
//      recorded beside it; the criterion still reads as it did.
//
// State is derived, never stored. Only the verdict is a recorded act.

/** What a criterion asks for. Closed: every value here has one branch below. */
export const CRITERION_KINDS = [
  "approvals",
  "evidence",
  "checklist",
  "dependencies",
] as const;
export type CriterionKind = (typeof CRITERION_KINDS)[number];

/**
 * Kinds of evidence. Aligned with Symbolic Flow's evidence types so a record
 * that crosses the bus keeps its meaning, plus the sources only Operate sees.
 */
export const EVIDENCE_KINDS = [
  "approval",
  "pull_request",
  "check_run",
  "deployment",
  "test_report",
  "shiptruth_verdict",
  "flow_criterion",
  "call_approval",
  "document",
  "demo",
  "review",
] as const;
export type EvidenceKind = (typeof EVIDENCE_KINDS)[number];

export type VerificationPath = "source" | "resolver" | "person";

/**
 * How each kind becomes verified. `source`: by whatever delivered it (an
 * adapter, a bus consumer); `resolver`: by the server resolving the reference;
 * `person`: by a named person who did not claim it. `approval` is a vote and
 * is counted rather than verified.
 */
export const EVIDENCE_VERIFICATION: Record<EvidenceKind, VerificationPath> = {
  approval: "person",
  pull_request: "source",
  check_run: "source",
  deployment: "source",
  test_report: "source",
  shiptruth_verdict: "source",
  flow_criterion: "source",
  call_approval: "source",
  document: "resolver",
  demo: "person",
  review: "person",
};

export const VERDICTS = ["go", "hold", "stop", "rework"] as const;
export type Verdict = (typeof VERDICTS)[number];

export const VERDICT_LABEL: Record<Verdict, string> = {
  go: "Go",
  hold: "Hold",
  stop: "Stop",
  rework: "Rework",
};

/**
 * Who records the verdict.
 *
 * `people`: a person, when the gate is ready (or past it, with a waiver).
 * `auto`: the system, the moment the gate is ready, and only ever Go.
 * `external`: another app (Govern). Operate collects votes for it and records
 * the answer it sends back.
 */
export const DECIDERS = ["people", "auto", "external"] as const;
export type Decider = (typeof DECIDERS)[number];

export type Result = "pass" | "fail" | "neutral";

type CriterionBase = { id: string; label: string; must: boolean };
export type GateCriterion =
  | (CriterionBase & { kind: "approvals"; min: number; excludeAuthor: boolean })
  | (CriterionBase & { kind: "evidence"; accepts: EvidenceKind[]; min: number })
  | (CriterionBase & { kind: "checklist" })
  | (CriterionBase & { kind: "dependencies" });

export type GateDef = {
  title: string;
  criteria: GateCriterion[];
  decider: Decider;
};

export type ActorType = "user" | "agent" | "system" | "external";
export type GateActor = { type: ActorType; id: string; name?: string };

/**
 * One row of evidence. A claim has no `verifies`; a verification points at
 * the claim it reads. Rows are never edited: a changed fact is a new row.
 */
export type EvidenceRow = {
  id: string;
  criterionId: string;
  kind: EvidenceKind;
  result: Result;
  by: GateActor;
  at: number;
  /** Set on a verification: the claim this row verifies. */
  verifies?: string;
  /** Set on a row that makes an earlier one stale (a newer run, a new commit). */
  invalidates?: string;
};

export type Decision = {
  verdict: Verdict;
  byType: "user" | "system" | "external";
  byId: string;
  at: number;
  /** Criteria decided past. They still read as they did. */
  waived?: string[];
};

/** What the gate cannot see for itself, read from the subject. */
export type GateFacts = {
  /** The subject's author, for `excludeAuthor`. */
  authorId?: string;
  /** Null when the subject has no checklist: nothing on it is open. */
  checklistDone: boolean | null;
  dependenciesDone: boolean;
};

export type CriterionState = "missing" | "claimed" | "verified" | "failed" | "stale";

export type CriterionView = GateCriterion & {
  state: CriterionState;
  /** Counted toward `need`: distinct approvers, or verified passing evidence. */
  have: number;
  need: number;
  /** Who verified it, for the row's tag. */
  verifiedBy?: GateActor;
  /** Who claimed the latest unverified evidence, for the row's tag. */
  claimedBy?: GateActor;
  waived: boolean;
};

export type GateState = "gathering" | "contested" | "ready" | "decided";

export type GateView = {
  title: string;
  decider: Decider;
  state: GateState;
  verdict?: Verdict;
  decision?: Decision;
  criteria: CriterionView[];
  mustTotal: number;
  mustVerified: number;
  /** Nobody has recorded a verdict. The gate stands until somebody does. */
  waiting: boolean;
  /** Must criteria that are not verified: what a waiver would name. */
  unmet: string[];
};

// ── Normalization ────────────────────────────────────────────────────────

const ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const MAX_CRITERIA = 12;
const MAX_TITLE = 120;
const MAX_LABEL = 120;

function isRecord(x: unknown): x is Record<string, unknown> {
  return typeof x === "object" && x !== null && !Array.isArray(x);
}

function cleanText(x: unknown, max: number): string | null {
  if (typeof x !== "string") return null;
  const t = x.trim().replace(/\s+/g, " ");
  if (!t) return null;
  return t.slice(0, max);
}

function count(x: unknown, fallback: number): number | null {
  if (x === undefined) return fallback;
  if (typeof x !== "number" || !Number.isInteger(x)) return null;
  return x >= 1 && x <= 10 ? x : null;
}

/** The words a criterion goes by when its author gave it none. */
export function defaultLabel(c: { kind: CriterionKind; min?: number }): string {
  switch (c.kind) {
    case "approvals":
      return c.min === undefined || c.min === 1 ? "Approval" : `${c.min} approvals`;
    case "evidence":
      return "Evidence";
    case "checklist":
      return "Checklist done";
    case "dependencies":
      return "Blockers done";
  }
}

function normalizeCriterion(input: unknown): GateCriterion | null {
  if (!isRecord(input)) return null;
  const kind = input.kind;
  if (typeof kind !== "string" || !(CRITERION_KINDS as readonly string[]).includes(kind)) {
    return null;
  }
  const id = typeof input.id === "string" ? input.id : "";
  if (!ID_PATTERN.test(id)) return null;
  if (input.must !== undefined && typeof input.must !== "boolean") return null;
  const must = input.must ?? true;

  switch (kind as CriterionKind) {
    case "approvals": {
      const min = count(input.min, 1);
      if (min === null) return null;
      if (input.excludeAuthor !== undefined && typeof input.excludeAuthor !== "boolean") {
        return null;
      }
      return {
        id,
        kind: "approvals",
        min,
        excludeAuthor: input.excludeAuthor ?? false,
        must,
        label: cleanText(input.label, MAX_LABEL) ?? defaultLabel({ kind: "approvals", min }),
      };
    }
    case "evidence": {
      const min = count(input.min, 1);
      if (min === null) return null;
      if (!Array.isArray(input.accepts) || input.accepts.length === 0) return null;
      const accepts: EvidenceKind[] = [];
      for (const k of input.accepts) {
        // A vote is counted by an approvals criterion, never offered as
        // evidence: one rule for "who agreed", not two.
        if (
          typeof k !== "string" ||
          k === "approval" ||
          !(EVIDENCE_KINDS as readonly string[]).includes(k)
        ) {
          return null;
        }
        if (!accepts.includes(k as EvidenceKind)) accepts.push(k as EvidenceKind);
      }
      return {
        id,
        kind: "evidence",
        accepts,
        min,
        must,
        label: cleanText(input.label, MAX_LABEL) ?? defaultLabel({ kind: "evidence" }),
      };
    }
    case "checklist":
    case "dependencies":
      return {
        id,
        kind: kind as "checklist" | "dependencies",
        must,
        label: cleanText(input.label, MAX_LABEL) ?? defaultLabel({ kind: kind as CriterionKind }),
      };
  }
}

/**
 * A gate definition, or null.
 *
 * Refuses rather than repairs, for the reason a situation does: a gate that
 * half-parses guards something different from what its author wrote, and the
 * honest failure is no gate rather than a weaker one. Unknown keys are dropped.
 */
export function normalizeGate(input: unknown): GateDef | null {
  if (!isRecord(input)) return null;
  const title = cleanText(input.title, MAX_TITLE);
  if (!title) return null;
  const decider = input.decider ?? "people";
  if (typeof decider !== "string" || !(DECIDERS as readonly string[]).includes(decider)) {
    return null;
  }
  if (!Array.isArray(input.criteria)) return null;
  if (input.criteria.length === 0 || input.criteria.length > MAX_CRITERIA) return null;
  const criteria: GateCriterion[] = [];
  const seen = new Set<string>();
  for (const raw of input.criteria) {
    const c = normalizeCriterion(raw);
    if (!c || seen.has(c.id)) return null;
    seen.add(c.id);
    criteria.push(c);
  }
  return { title, criteria, decider: decider as Decider };
}

/**
 * A gate a person or an agent may write onto a status or a task. `external`
 * is reserved for gates another app asks for: nobody inside Operate may make a
 * gate that only an outside app can open.
 */
export function normalizeGateTemplate(input: unknown): GateDef | null {
  const def = normalizeGate(input);
  return def && def.decider !== "external" ? def : null;
}

// ── Who may do what ──────────────────────────────────────────────────────

export type Permission = { ok: true } | { ok: false; reason: string };
const OK: Permission = { ok: true };
const no = (reason: string): Permission => ({ ok: false, reason });

/** Anyone may put evidence forward. Whether it counts is another question. */
export function canClaim(actor: GateActor, kind: EvidenceKind): Permission {
  if (kind === "approval") return no("Approvals are votes, not evidence.");
  if (actor.type === "user" || actor.type === "agent") return OK;
  if (actor.type === "system" || actor.type === "external") return OK;
  return no("Unknown actor.");
}

/** Whether `actor` may verify `claim`. The whole asymmetry lives here. */
export function canVerify(actor: GateActor, claim: EvidenceRow): Permission {
  if (claim.verifies !== undefined) return no("That row is itself a verification.");
  if (actor.type === "agent") return no("An agent can claim evidence but never verify it.");
  const path = EVIDENCE_VERIFICATION[claim.kind];
  switch (path) {
    case "source":
      return actor.type === "external" || actor.type === "system"
        ? OK
        : no("Only the source that reported this can verify it.");
    case "resolver":
      return actor.type === "system"
        ? OK
        : no("This is verified by resolving the reference, not by a person.");
    case "person":
      if (actor.type !== "user") return no("A person verifies this.");
      if (actor.id === claim.by.id) return no("Someone other than the person who claimed it verifies it.");
      return OK;
  }
}

/** Whether `actor` may cast a vote that counts toward `criterion`. */
export function canVote(
  actor: GateActor,
  criterion: GateCriterion,
  facts: Pick<GateFacts, "authorId">,
): Permission {
  if (criterion.kind !== "approvals") return no("This criterion is not an approval.");
  if (actor.type !== "user") return no("Only a person can approve.");
  if (criterion.excludeAuthor && facts.authorId !== undefined && facts.authorId === actor.id) {
    return no("Someone other than the author approves this.");
  }
  return OK;
}

// ── Derivation ───────────────────────────────────────────────────────────

/** Rows that a later row has made stale. */
function staleIds(rows: EvidenceRow[]): Set<string> {
  const out = new Set<string>();
  for (const r of rows) if (r.invalidates) out.add(r.invalidates);
  return out;
}

/**
 * A claim's standing: the latest eligible verification decides it. An
 * ineligible "verification" (an agent's, the claimant's own) is ignored as if
 * it were never written, so a forged row cannot count even if one is stored.
 */
function claimStanding(
  claim: EvidenceRow,
  rows: EvidenceRow[],
): { verified: boolean; result: Result; by?: GateActor } {
  let latest: EvidenceRow | undefined;
  for (const r of rows) {
    if (r.verifies !== claim.id) continue;
    if (!canVerify(r.by, claim).ok) continue;
    if (!latest || r.at >= latest.at) latest = r;
  }
  return latest
    ? { verified: true, result: latest.result, by: latest.by }
    : { verified: false, result: claim.result };
}

function viewOf(
  c: GateCriterion,
  rows: EvidenceRow[],
  stale: Set<string>,
  facts: GateFacts,
  waived: Set<string>,
): CriterionView {
  const base = { ...c, waived: waived.has(c.id) };
  switch (c.kind) {
    case "approvals": {
      // Distinct people, latest vote each. A vote that does not count (an
      // agent's, the author's under four-eyes) is ignored rather than refused
      // here: refusing is the backend's job, counting is this function's.
      const latest = new Map<string, EvidenceRow>();
      for (const r of rows) {
        if (r.criterionId !== c.id || r.kind !== "approval" || r.verifies !== undefined) continue;
        if (stale.has(r.id)) continue;
        if (!canVote(r.by, c, facts).ok) continue;
        const prev = latest.get(r.by.id);
        if (!prev || r.at >= prev.at) latest.set(r.by.id, r);
      }
      const votes = [...latest.values()];
      const have = votes.filter((v) => v.result === "pass").length;
      const refused = votes.find((v) => v.result === "fail");
      if (refused) {
        return { ...base, state: "failed", have, need: c.min, verifiedBy: refused.by };
      }
      const last = votes.filter((v) => v.result === "pass").sort((a, b) => b.at - a.at)[0];
      return {
        ...base,
        state: have >= c.min ? "verified" : "missing",
        have,
        need: c.min,
        verifiedBy: last?.by,
      };
    }
    case "evidence": {
      const claims = rows.filter(
        (r) =>
          r.criterionId === c.id &&
          r.verifies === undefined &&
          r.kind !== "approval" &&
          c.accepts.includes(r.kind),
      );
      const live = claims.filter((r) => !stale.has(r.id));
      let have = 0;
      let failedBy: GateActor | undefined;
      let verifiedBy: GateActor | undefined;
      let claimedBy: GateActor | undefined;
      let latestUnverifiedAt = -Infinity;
      for (const claim of live) {
        const s = claimStanding(claim, rows);
        if (s.verified && s.result === "fail") failedBy = s.by;
        else if (s.verified && s.result === "pass") {
          have += 1;
          verifiedBy = s.by;
        } else if (!s.verified && claim.at > latestUnverifiedAt) {
          latestUnverifiedAt = claim.at;
          claimedBy = claim.by;
        }
      }
      const state: CriterionState = failedBy
        ? "failed"
        : have >= c.min
          ? "verified"
          : claimedBy
            ? "claimed"
            : claims.length > 0
              ? "stale"
              : "missing";
      return {
        ...base,
        state,
        have,
        need: c.min,
        verifiedBy: failedBy ?? verifiedBy,
        claimedBy,
      };
    }
    case "checklist": {
      const done = facts.checklistDone !== false;
      return { ...base, state: done ? "verified" : "missing", have: done ? 1 : 0, need: 1 };
    }
    case "dependencies": {
      const done = facts.dependenciesDone;
      return { ...base, state: done ? "verified" : "missing", have: done ? 1 : 0, need: 1 };
    }
  }
}

/** Everything anyone needs to know about a gate, derived. */
export function gateView(
  def: GateDef,
  evidence: EvidenceRow[],
  facts: GateFacts,
  decision?: Decision,
): GateView {
  const stale = staleIds(evidence);
  const waived = new Set(decision?.waived ?? []);
  const criteria = def.criteria.map((c) => viewOf(c, evidence, stale, facts, waived));
  const must = criteria.filter((c) => c.must);
  const mustVerified = must.filter((c) => c.state === "verified").length;
  const unmet = must.filter((c) => c.state !== "verified").map((c) => c.id);
  const state: GateState = decision
    ? "decided"
    : must.some((c) => c.state === "failed")
      ? "contested"
      : unmet.length === 0
        ? "ready"
        : "gathering";
  return {
    title: def.title,
    decider: def.decider,
    state,
    verdict: decision?.verdict,
    decision,
    criteria,
    mustTotal: must.length,
    mustVerified,
    waiting: decision === undefined,
    unmet,
  };
}

/** Is this gate passed: decided Go. Nothing else opens it. */
export function isPassed(view: GateView): boolean {
  return view.verdict === "go";
}

/**
 * The verdict the system records on its own, if any. Only `auto` gates, only
 * when ready, and only ever Go: a failing check is retried, not killed.
 */
export function autoVerdict(view: GateView): Verdict | null {
  return view.decider === "auto" && view.state === "ready" ? "go" : null;
}

/**
 * Whether `actor` may record `verdict` now, and if so the decision to record.
 *
 * Going while must criteria are unmet is a waiver: it needs a reason, and the
 * decision names every unmet criterion so the record says exactly what was
 * decided past.
 */
export function decide(
  view: GateView,
  actor: GateActor,
  verdict: Verdict,
  at: number,
  waiver?: { note: string },
): { ok: true; decision: Decision } | { ok: false; reason: string } {
  if (view.decision?.byType === "external") {
    return { ok: false, reason: "This gate was decided by the app that asked for it." };
  }
  if (view.decider === "external") {
    return actor.type === "external"
      ? { ok: true, decision: { verdict, byType: "external", byId: actor.id, at } }
      : { ok: false, reason: "The app that asked for this gate decides it." };
  }
  if (actor.type === "system") {
    return autoVerdict(view) === verdict && view.waiting
      ? { ok: true, decision: { verdict, byType: "system", byId: actor.id, at } }
      : { ok: false, reason: "The system only opens a ready automatic gate." };
  }
  if (actor.type !== "user") {
    return { ok: false, reason: "Only a person decides a gate." };
  }
  if (verdict === "go" && view.unmet.length > 0) {
    if (!waiver || !waiver.note.trim()) {
      return {
        ok: false,
        reason: "Going past unmet criteria is a waiver, and a waiver needs a reason.",
      };
    }
    return {
      ok: true,
      decision: { verdict, byType: "user", byId: actor.id, at, waived: [...view.unmet] },
    };
  }
  return { ok: true, decision: { verdict, byType: "user", byId: actor.id, at } };
}

/** One sentence on what the gate still needs, for refusals and agents. */
export function describeOutstanding(view: GateView): string {
  if (view.verdict && view.verdict !== "go") {
    return `${view.title} was decided ${VERDICT_LABEL[view.verdict]}.`;
  }
  if (view.verdict === "go") return `${view.title} is passed.`;
  const parts = view.criteria
    .filter((c) => c.must && c.state !== "verified")
    .map((c) => {
      if (c.kind === "approvals") return `${c.label} (${c.have} of ${c.need})`;
      if (c.state === "claimed") return `${c.label} (claimed, not verified)`;
      if (c.state === "failed") return `${c.label} (failed)`;
      if (c.state === "stale") return `${c.label} (out of date)`;
      return c.label;
    });
  if (parts.length === 0) {
    return view.decider === "people"
      ? `${view.title} is ready for a person to decide.`
      : `${view.title} is ready.`;
  }
  return `${view.title} needs: ${parts.join(", ")}.`;
}

// ── The task approval gate, read as a gate ───────────────────────────────

/** The task fields the approval gate (and ADR 0026) has always used. */
export type LegacyTaskFields = {
  _id: string;
  createdByClerkId?: string;
  requiresApproval?: boolean;
  approvalsRequired?: number;
  approverIds?: string[];
  approvedByClerkId?: string;
  approvedAt?: number;
  callApproval?:
    | "approved"
    | "denied"
    | "expired"
    | "executed"
    | "failed"
    | "refused";
  sourceUrn?: string;
};

const GOVERN_CALL_PREFIX = "urn:admetos:govern:call_approval:";

/**
 * Today's approval gate expressed as a gate, without touching a row.
 *
 * Null when the task has no gate. Votes are the approver ids, in order; a task
 * approved by one person under the single-approval rule has that person as its
 * one vote. Govern's record is an external decision, and it outranks the
 * local one, exactly as `awaitingApproval` reads it.
 */
export function legacyTaskGate(task: LegacyTaskFields): {
  def: GateDef;
  evidence: EvidenceRow[];
  decision?: Decision;
} | null {
  if (task.requiresApproval !== true) return null;
  const min = Math.max(1, Math.min(10, task.approvalsRequired ?? 1));
  const external =
    task.callApproval !== undefined ||
    (task.sourceUrn?.startsWith(GOVERN_CALL_PREFIX) ?? false);
  const def: GateDef = {
    title: "Approval",
    decider: external ? "external" : "people",
    criteria: [
      {
        id: "approvals",
        kind: "approvals",
        min,
        excludeAuthor: false,
        must: true,
        label: defaultLabel({ kind: "approvals", min }),
      },
    ],
  };
  const voters = [...(task.approverIds ?? [])];
  if (voters.length === 0 && task.approvedByClerkId && task.callApproval === undefined) {
    voters.push(task.approvedByClerkId);
  }
  const evidence: EvidenceRow[] = voters.map((id, i) => ({
    id: `${task._id}:vote:${i}`,
    criterionId: "approvals",
    kind: "approval",
    result: "pass",
    by: { type: "user", id },
    at: i,
  }));

  let decision: Decision | undefined;
  if (task.callApproval !== undefined) {
    const ended = task.callApproval === "denied" || task.callApproval === "expired";
    decision = {
      verdict: ended ? "stop" : "go",
      byType: "external",
      byId: task.sourceUrn ?? "govern",
      at: 0,
    };
  } else if (task.approvedAt !== undefined) {
    decision = {
      verdict: "go",
      byType: "user",
      byId: task.approvedByClerkId ?? voters[voters.length - 1] ?? "unknown",
      at: task.approvedAt,
    };
  }
  return { def, evidence, decision };
}
