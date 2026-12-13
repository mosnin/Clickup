// A process: the recurring operations a team runs again and again ("month-end
// close", "onboard a new hire", "weekly vendor review"), as an object.
//
// A definition is an ordered set of steps. An instance is one run of it, and
// a run is nothing new: each step becomes an ordinary task, made by the same
// core every other task is made by, in the list the process lives in. Order
// is a dependency (step n is blocked by step n-1, the rule completion already
// enforces), and a step's gate is an ordinary gate on the task's way into the
// list's done column (src/lib/gate.ts). So automations, routing, claims,
// approvals and events behave exactly as they do for any task, and there is no
// second task path to drift.
//
// A definition may name the Pipes system it came from (`urn:admetos:pipes:…`)
// and that system's version. It is a link, stored and published, never
// fetched: Operate has no Pipes client, and running a process must not depend
// on one.
//
// Pure, so the backend that enforces it, an agent reading it over MCP and the
// tests all run the same rules. Like every normalizer that reads what an agent
// wrote, it refuses rather than repairs: a step that cannot be read is a run
// that would do something nobody asked for.

import { normalizeGateTemplate, type GateDef } from "./gate";

export const MAX_STEPS = 30;
export const MAX_NAME = 120;
export const MAX_STEP_TITLE = 200;
export const MAX_STEP_DESCRIPTION = 2000;
export const MAX_VERSION = 64;

/** One step of a definition. Its gate is decided by people (see `normalizeStep`). */
export type ProcessStep = {
  title: string;
  description?: string;
  gate?: GateDef;
};

export type ProcessSource = { urn: string; version?: string };

export type InstanceStatus = "running" | "completed" | "canceled";

/** A Pipes system, or a version of one. Nothing else may be a process's source. */
const PIPES_URN = /^urn:admetos:pipes:[a-z][a-z0-9_]{0,39}:[A-Za-z0-9._~-]{1,128}$/;

type Result<T> = { ok: true; value: T } | { ok: false; reason: string };

function text(value: unknown, max: number): string {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

export function normalizeProcessName(value: unknown): Result<string> {
  const name = text(value, MAX_NAME);
  return name ? { ok: true, value: name } : { ok: false, reason: "A process needs a name." };
}

/**
 * One step. A gate is held to the same template rules as a column's, and is
 * always decided by people: a step's gate is raised on the task when the run
 * starts, and a gate raised by the run that then opens itself would guard
 * nothing (the rule `requestGateCore` applies to every ad hoc gate).
 */
export function normalizeStep(raw: unknown, index: number): Result<ProcessStep> {
  const at = `Step ${index + 1}`;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, reason: `${at} is not a step.` };
  }
  const r = raw as Record<string, unknown>;
  const title = text(r.title, MAX_STEP_TITLE);
  if (!title) return { ok: false, reason: `${at} needs a title.` };
  const description = text(r.description, MAX_STEP_DESCRIPTION);
  let gate: GateDef | undefined;
  if (r.gate !== undefined && r.gate !== null) {
    const def = normalizeGateTemplate({
      ...(r.gate as Record<string, unknown>),
      decider: "people",
    });
    if (!def) {
      return {
        ok: false,
        reason: `${at}'s gate needs a title and 1 to 12 criteria (approvals, evidence, checklist, dependencies).`,
      };
    }
    gate = def;
  }
  return {
    ok: true,
    value: { title, ...(description ? { description } : {}), ...(gate ? { gate } : {}) },
  };
}

export function normalizeSteps(raw: unknown): Result<ProcessStep[]> {
  if (!Array.isArray(raw) || raw.length === 0) {
    return { ok: false, reason: "A process needs at least one step." };
  }
  if (raw.length > MAX_STEPS) {
    return { ok: false, reason: `A process has at most ${MAX_STEPS} steps.` };
  }
  const steps: ProcessStep[] = [];
  for (let i = 0; i < raw.length; i++) {
    const step = normalizeStep(raw[i], i);
    if (!step.ok) return step;
    steps.push(step.value);
  }
  return { ok: true, value: steps };
}

/** The Pipes system a definition came from, or null for none. Anything else is refused. */
export function normalizeSource(
  urn: unknown,
  version: unknown,
): Result<ProcessSource | null> {
  if (urn === undefined || urn === null || urn === "") {
    if (version !== undefined && version !== null && version !== "") {
      return { ok: false, reason: "A source version needs a source." };
    }
    return { ok: true, value: null };
  }
  if (typeof urn !== "string" || !PIPES_URN.test(urn.trim())) {
    return { ok: false, reason: "A source is a Pipes system: urn:admetos:pipes:<kind>:<id>." };
  }
  const v = text(version, MAX_VERSION);
  if (version !== undefined && version !== null && version !== "" && !v) {
    return { ok: false, reason: "A source version is a short string." };
  }
  return { ok: true, value: { urn: urn.trim(), ...(v ? { version: v } : {}) } };
}

/** What a run's steps add up to, from their status categories (undefined: the task is gone). */
export function instanceProgress(
  categories: (string | undefined)[],
): { done: number; total: number; finished: boolean } {
  let done = 0;
  for (const c of categories) {
    // A deleted step is out of the run's way, the same as a closed one.
    if (c === undefined || c === "complete" || c === "closed") done += 1;
  }
  return { done, total: categories.length, finished: done === categories.length };
}

/** The run, as the shared model's run card states it. */
export function runState(status: InstanceStatus): "running" | "succeeded" | "canceled" {
  return status === "completed" ? "succeeded" : status;
}
