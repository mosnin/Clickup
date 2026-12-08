// Plan levels: strategic, tactical, operational.
//
// A level is a PROPERTY of a piece of planning, never a place. There is no
// strategy page: a goal is strategic wherever it is drawn, a sprint is tactical,
// a task is operational, and a plan question carries the level it was raised
// at. The same three names are used by Pipes, so a loop designed there and the
// work it drives here agree about what kind of thinking each part is (in Viable
// System Model terms: strategic is systems 5 and 4, tactical is system 3,
// operational is system 1).
//
// Three rules live here and nowhere else, so the canvas, the server and an
// agent's tool reply cannot disagree:
//
// **Who may settle what.** An agent settles operational questions; above that
// it proposes, and a person accepts (the consent shape plans already use for
// `needsHuman`). In a workspace, a strategic decision is accepted by an owner or
// an admin; a member's strategic decision lands as a proposal for them.
//
// **How far a claim reaches.** Calibration grades a decision against what its
// author expected. A strategic claim that is graded next week is not a
// strategic claim, so each level has a horizon range and the picker offers only
// the horizons inside it.
//
// **How a level is graded against the one above.** A strategic decision is
// served by tactical ones; when the strategic claim misses, whether the
// tactical claims under it held is what says if the bet was wrong or the
// execution was (`readCascade`).

export const PLAN_LEVELS = ["strategic", "tactical", "operational"] as const;
export type PlanLevel = (typeof PLAN_LEVELS)[number];

export const PLAN_LEVEL_LABEL: Record<PlanLevel, string> = {
  strategic: "Strategic",
  tactical: "Tactical",
  operational: "Operational",
};

/** Viable System Model systems each level covers. Shared with Pipes. */
export const VSM_SYSTEMS: Record<PlanLevel, readonly number[]> = {
  strategic: [5, 4],
  tactical: [3],
  operational: [1],
};

/**
 * The level a question takes when nobody chose one. Operational, because that
 * is what every question was before levels existed: an agent settles it unless
 * a person reserved it. Defaulting higher would quietly take that away from
 * every plan already written. Tactics and strategy are raised on purpose.
 */
export const DEFAULT_LEVEL: PlanLevel = "operational";

export function normalizeLevel(input: unknown): PlanLevel | null {
  return PLAN_LEVELS.includes(input as PlanLevel) ? (input as PlanLevel) : null;
}

/** The level of a stored question: its own, or the default. */
export function levelOf(input: unknown): PlanLevel {
  return normalizeLevel(input) ?? DEFAULT_LEVEL;
}

/**
 * The level each kind of record already is. Nothing is stored for these: a
 * goal cannot be operational, and a field that could say so would be a second
 * answer to a question the kind already answers.
 */
export const LEVEL_OF_KIND = {
  goal: "strategic",
  roadmap: "tactical",
  roadmap_phase: "tactical",
  milestone: "tactical",
  sprint: "tactical",
  task: "operational",
  run: "operational",
} as const satisfies Record<string, PlanLevel>;

export type LeveledKind = keyof typeof LEVEL_OF_KIND;

export function levelOfKind(kind: string): PlanLevel | null {
  return (LEVEL_OF_KIND as Record<string, PlanLevel>)[kind] ?? null;
}

/** The level a level answers to, or null at the top. */
export function above(level: PlanLevel): PlanLevel | null {
  const i = PLAN_LEVELS.indexOf(level);
  return i > 0 ? PLAN_LEVELS[i - 1] : null;
}

/**
 * Whether `child` may serve `parent`. Exactly one step up: an operational
 * question serving a strategic decision skips the tactics that would say how,
 * which is the gap a cascade exists to show.
 */
export function canServe(child: PlanLevel, parent: PlanLevel): boolean {
  return above(child) === parent;
}

// ── Who settles what ───────────────────────────────────────────────────

export type LevelActor =
  | { type: "system" }
  | { type: "agent" }
  /** `governs`: owner or admin of the workspace, or the owner of a personal space. */
  | { type: "user"; governs: boolean };

/** "settle": the decision is accepted as it lands. "propose": a person accepts it. */
export type Authority = "settle" | "propose";

export function authorityAt(actor: LevelActor, level: PlanLevel): Authority {
  if (actor.type === "system") return "settle";
  if (actor.type === "agent") return level === "operational" ? "settle" : "propose";
  return level === "strategic" && !actor.governs ? "propose" : "settle";
}

/** Who may accept a proposal at this level. Never an agent. */
export function mayAccept(actor: LevelActor, level: PlanLevel): boolean {
  if (actor.type !== "user") return false;
  return level !== "strategic" || actor.governs;
}

export function acceptRefusal(level: PlanLevel): string {
  return level === "strategic"
    ? "A strategic decision is accepted by a workspace owner or admin."
    : "A person accepts this decision.";
}

// ── How far a claim reaches ────────────────────────────────────────────

const DAY = 86_400_000;

/** Every horizon offered anywhere. Typing a date is a worse question than picking. */
export const LEVEL_HORIZONS: { label: string; days: number }[] = [
  { label: "In a week", days: 7 },
  { label: "In two weeks", days: 14 },
  { label: "In a month", days: 30 },
  { label: "In a quarter", days: 90 },
  { label: "In half a year", days: 182 },
  { label: "In a year", days: 365 },
];

/** Inclusive horizon range per level, in days. Ranges overlap on purpose. */
export const HORIZON_RANGE: Record<PlanLevel, { min: number; max: number }> = {
  operational: { min: 7, max: 30 },
  tactical: { min: 14, max: 90 },
  strategic: { min: 90, max: 365 },
};

export function horizonsFor(level: PlanLevel): { label: string; days: number }[] {
  const { min, max } = HORIZON_RANGE[level];
  return LEVEL_HORIZONS.filter((h) => h.days >= min && h.days <= max);
}

export function defaultHorizon(level: PlanLevel): number {
  return { operational: 14, tactical: 30, strategic: 90 }[level];
}

/**
 * Whether a claim made at `now` reaching to `dueAt` fits its level. A day of
 * slack either side, because a horizon picked as "in a quarter" and saved a
 * moment later must not be refused for being a few seconds short.
 */
export function checkHorizon(
  level: PlanLevel,
  now: number,
  dueAt: number,
): { ok: true } | { ok: false; reason: string } {
  const days = (dueAt - now) / DAY;
  const { min, max } = HORIZON_RANGE[level];
  if (days < min - 1) {
    return {
      ok: false,
      reason: `A ${level} claim looks at least ${min} days ahead.`,
    };
  }
  if (days > max + 1) {
    return {
      ok: false,
      reason: `A ${level} claim is graded within ${max} days. Raise the question a level up for longer.`,
    };
  }
  return { ok: true };
}

// ── Grading a level against the one above ──────────────────────────────

export type GradedVerdict = "pending" | "met" | "missed" | "unevaluable";

/**
 * What a strategic (or tactical) claim's outcome means, read with the claims
 * that served it.
 *
 * - `held`: the claim above held.
 * - `bet`: it missed while most of what served it held. The work was done and
 *   the outcome still did not follow, so the bet was wrong.
 * - `execution`: it missed and most of what served it missed too.
 * - `unserved`: it missed and nothing graded served it, so there is nothing to
 *   tell the two apart with.
 * - `pending`: not graded yet, or not gradable.
 */
export type CascadeReading = "held" | "bet" | "execution" | "unserved" | "pending";

export function readCascade(
  parent: GradedVerdict,
  children: GradedVerdict[],
): { reading: CascadeReading; met: number; graded: number } {
  const graded = children.filter((v) => v === "met" || v === "missed");
  const met = graded.filter((v) => v === "met").length;
  const base = { met, graded: graded.length };
  if (parent === "met") return { reading: "held", ...base };
  if (parent !== "missed") return { reading: "pending", ...base };
  if (graded.length === 0) return { reading: "unserved", ...base };
  return { reading: met * 2 > graded.length ? "bet" : "execution", ...base };
}

export function describeCascade(r: {
  reading: CascadeReading;
  met: number;
  graded: number;
}): string | null {
  switch (r.reading) {
    case "bet":
      return `Missed, though ${r.met} of ${r.graded} claims under it held. The bet, not the work.`;
    case "execution":
      return `Missed, and ${r.graded - r.met} of ${r.graded} claims under it missed too.`;
    case "unserved":
      return "Missed, with nothing graded under it to say why.";
    default:
      return null;
  }
}

// ── Tactical targets under a goal ──────────────────────────────────────
//
// A strategic goal is served by tactical targets: milestones, sprints and
// roadmap phases, each linked to it by `goalId`. The goal reads them live;
// nothing here is stored. "Done" is each target's own answer (a milestone
// marked complete, a sprint finished, a phase whose projects are all done),
// so the goal can never claim more progress than the work under it shows.

export type ServingKind = "milestone" | "sprint" | "roadmap_phase";
export const SERVING_KINDS: readonly ServingKind[] = ["milestone", "sprint", "roadmap_phase"];

export type ServingTarget = { kind: ServingKind; done: boolean; due?: number };

export function rollupServing(
  targets: ServingTarget[],
  now: number,
): { total: number; done: number; late: number } {
  let done = 0;
  let late = 0;
  for (const t of targets) {
    if (t.done) done += 1;
    else if (t.due !== undefined && Number.isFinite(t.due) && t.due < now) late += 1;
  }
  return { total: targets.length, done, late };
}

/** One line for a goal's targets, or null when nothing serves it. */
export function describeServing(r: { total: number; done: number; late: number }): string | null {
  if (r.total === 0) return null;
  const base = `${r.done} of ${r.total} targets done`;
  return r.late > 0 ? `${base}, ${r.late} late` : base;
}
