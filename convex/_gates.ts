// The backend half of gates (src/lib/gate.ts holds every rule; this file
// only reads rows into that shape and writes the acts it allows).
//
// One promise matters more than the rest: a refusal writes nothing. A gate
// row is created by the first act that needs one (a vote, evidence, a
// request, a verdict), and a Convex mutation that throws rolls back, so a
// refused move cannot leave a half-made gate behind.

import { ConvexError } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import type { MutationCtx, QueryCtx } from "./_generated/server";
import type { Actor } from "./_agentAuth";
import { emitEvent, scopeForList } from "./events";
import { reconcileRun } from "./_processRuns";
import {
  decide,
  describeOutstanding,
  gateView,
  normalizeGate,
  normalizeGateTemplate,
  type Decision,
  type EvidenceRow,
  type GateActor,
  type GateDef,
  type GateFacts,
  type GateView,
  type Verdict,
} from "../src/lib/gate";

type Ctx = QueryCtx | MutationCtx;

/** The template on a status, if it has a usable one. */
export function statusGate(status: Doc<"listStatuses"> | null): GateDef | null {
  return status ? normalizeGateTemplate(status.gate) : null;
}

/** The live gate row for this task on its way into this status, if any. */
export async function openGateRow(
  ctx: Ctx,
  taskId: Id<"tasks">,
  statusId: Id<"listStatuses">,
): Promise<Doc<"gates"> | null> {
  const rows = await ctx.db
    .query("gates")
    .withIndex("by_task_status", (q) => q.eq("taskId", taskId).eq("statusId", statusId))
    .collect();
  const live = rows.filter((r) => r.supersededAt === undefined);
  return live.sort((a, b) => b.createdAt - a.createdAt)[0] ?? null;
}

/**
 * What a row is judged against: its own snapshot when it has one (a decided
 * gate, an ad hoc gate), else the column's template as it is now. A template
 * row whose template was removed is no gate.
 */
function defFor(row: Doc<"gates"> | null, status: Doc<"listStatuses">): GateDef | null {
  if (row && row.criteria !== undefined) {
    return normalizeGate({ title: row.title, decider: row.decider, criteria: row.criteria });
  }
  if (row && !row.fromTemplate) return null;
  return statusGate(status);
}

export async function evidenceRows(ctx: Ctx, gateId: Id<"gates">): Promise<Doc<"gateEvidence">[]> {
  return await ctx.db
    .query("gateEvidence")
    .withIndex("by_gate", (q) => q.eq("gateId", gateId))
    .collect();
}

function toEvidenceRow(r: Doc<"gateEvidence">): EvidenceRow {
  return {
    id: r._id,
    criterionId: r.criterionId,
    kind: r.kind as EvidenceRow["kind"],
    result: r.result,
    by: { type: r.byType, id: r.byId, name: r.byName },
    at: r.createdAt,
    verifies: r.verifies,
    invalidates: r.invalidates,
  };
}

/** What the gate reads from its task. */
export async function factsFor(ctx: Ctx, task: Doc<"tasks">): Promise<GateFacts> {
  let dependenciesDone = true;
  for (const id of task.blockedByTaskIds ?? []) {
    const blocker = await ctx.db.get(id);
    if (!blocker) continue;
    const status = await ctx.db.get(blocker.statusId);
    if (status?.category !== "complete" && status?.category !== "closed") {
      dependenciesDone = false;
      break;
    }
  }
  const checklist = task.checklist ?? [];
  return {
    authorId: task.createdByClerkId,
    checklistDone: checklist.length === 0 ? null : checklist.every((i) => i.done),
    dependenciesDone,
  };
}

export type ResolvedGate = {
  status: Doc<"listStatuses">;
  row: Doc<"gates"> | null;
  def: GateDef;
  rows: Doc<"gateEvidence">[];
  view: GateView;
};

/** The gate on `task`'s way into `statusId`, or null when there is none. */
export async function resolveGate(
  ctx: Ctx,
  task: Doc<"tasks">,
  statusId: Id<"listStatuses">,
): Promise<ResolvedGate | null> {
  const status = await ctx.db.get(statusId);
  if (!status || status.listId !== task.listId) return null;
  const row = await openGateRow(ctx, task._id, statusId);
  const def = defFor(row, status);
  if (!def) return null;
  const rows = row ? await evidenceRows(ctx, row._id) : [];
  const decision = row?.decision as Decision | undefined;
  const view = gateView(def, rows.map(toEvidenceRow), await factsFor(ctx, task), decision);
  return { status, row, def, rows, view };
}

/** Every gate a task has ahead of it, in column order. */
export async function gatesForTask(ctx: Ctx, task: Doc<"tasks">): Promise<ResolvedGate[]> {
  const statuses = await ctx.db
    .query("listStatuses")
    .withIndex("by_list", (q) => q.eq("listId", task.listId))
    .collect();
  const out: ResolvedGate[] = [];
  for (const s of statuses.sort((a, b) => a.position - b.position)) {
    const g = await resolveGate(ctx, task, s._id);
    if (g) out.push(g);
  }
  return out;
}

/** The row for a gate, creating it if this is the first act on it. */
export async function materialize(
  ctx: MutationCtx,
  task: Doc<"tasks">,
  g: ResolvedGate,
  requestedBy?: Actor,
): Promise<Doc<"gates">> {
  if (g.row) return g.row;
  const now = Date.now();
  const id = await ctx.db.insert("gates", {
    taskId: task._id,
    listId: task.listId,
    statusId: g.status._id,
    fromTemplate: true,
    requestedByType: requestedBy?.type,
    requestedById: requestedBy?.id,
    createdAt: now,
    updatedAt: now,
  });
  return (await ctx.db.get(id))!;
}

export function gateActor(actor: Actor): GateActor {
  return { type: actor.type, id: actor.id, name: actor.name };
}

/**
 * Record a verdict. The rules are `decide` in src/lib/gate.ts; this writes
 * the result and snapshots what it was decided against, so a later change
 * to the column's template does not rewrite what this decision meant.
 */
export async function recordDecision(
  ctx: MutationCtx,
  task: Doc<"tasks">,
  g: ResolvedGate,
  actor: Actor,
  verdict: Verdict,
  waiver?: { note: string },
): Promise<Decision> {
  const result = decide(g.view, gateActor(actor), verdict, Date.now(), waiver);
  if (!result.ok) throw new ConvexError(result.reason);
  const row = await materialize(ctx, task, g);
  const decision: Decision & { note?: string; byName?: string } = {
    ...result.decision,
    byName: actor.name,
    ...(waiver?.note ? { note: waiver.note.trim().slice(0, 500) } : {}),
  };
  // A changed mind is kept: the earlier verdict moves to the history.
  const history = row.decision !== undefined ? [...(row.history ?? []), row.decision] : row.history;
  await ctx.db.patch(row._id, {
    title: g.def.title,
    decider: g.def.decider,
    criteria: g.def.criteria,
    decision,
    history,
    updatedAt: Date.now(),
  });
  await emitGateEvent(ctx, task, "gate.decided", actor, {
    gate: g.def.title,
    to: g.status.name,
    verdict,
    waived: result.decision.waived,
  });
  // A verdict can be what finishes a process step (its sign-off), whether or
  // not the task moves with it.
  await reconcileStepRun(ctx, task._id, actor);
  return result.decision;
}

const OPERATE: Actor = { type: "system", id: "operate", name: "Operate" };

/**
 * Every write to a gate ends here: a process step counts as done only once
 * its sign-off is Go, so a verdict or a superseded row can finish its run.
 * reconcileRun only ever moves running to completed, once.
 */
export async function reconcileStepRun(
  ctx: MutationCtx,
  taskId: Id<"tasks">,
  actor: Actor = OPERATE,
): Promise<void> {
  const task = await ctx.db.get(taskId);
  if (task?.processInstanceId) await reconcileRun(ctx, task.processInstanceId, actor);
}

/**
 * The gate check `updateTaskCore` runs before a task enters a status.
 *
 * Passes when the gate is decided Go. A ready automatic gate opens itself;
 * a ready people gate opens when a person moves the task, because moving it
 * IS deciding Go. Anything else is refused with what is still missing, and
 * nothing is written.
 */
export async function enforceGate(
  ctx: MutationCtx,
  task: Doc<"tasks">,
  statusId: Id<"listStatuses">,
  actor: Actor,
): Promise<void> {
  // A process step's sign-off guards being done, not one column: entering
  // any complete column passes through it, wherever the step's gate is.
  const signOff = await stepSignOffFor(ctx, task, statusId);
  if (signOff === "missing") {
    if (actor.type !== "user") {
      throw new ConvexError("This step needs a person's sign-off before it is done.");
    }
    // The column holding it is gone: a person finishing the step is the
    // sign-off, so the step stops waiting for one.
    await ctx.db.patch(task._id, { stepGateStatusId: undefined });
  }
  if (signOff === "pending") await enforceOne(ctx, task, task.stepGateStatusId!, actor);
  await enforceOne(ctx, task, statusId, actor);
}

/**
 * Where entering `statusId` stands with the process step's own sign-off:
 * "none" when it does not apply (not a step with one, not a complete column,
 * the sign-off's own column, or already passed), "pending" when its gate is
 * there and not yet Go, "missing" when the column holding it is gone.
 */
async function stepSignOffFor(
  ctx: Ctx,
  task: Doc<"tasks">,
  statusId: Id<"listStatuses">,
): Promise<"none" | "pending" | "missing"> {
  if (!task.stepGateStatusId || task.stepGateStatusId === statusId) return "none";
  const dest = await ctx.db.get(statusId);
  if (dest?.category !== "complete") return "none";
  return await stepSignOffState(ctx, task);
}

/**
 * The step's sign-off itself: "pending" while its gate stands undecided (or
 * decided anything but Go), "missing" if its column is gone, else "none".
 * This is also what decides whether a finished-looking step is done for its
 * run, so a path that sets a status without passing the gate (an automation,
 * a column recategorised or removed) cannot finish a run on its behalf.
 */
export async function stepSignOffState(
  ctx: Ctx,
  task: Doc<"tasks">,
): Promise<"none" | "pending" | "missing"> {
  if (!task.stepGateStatusId) return "none";
  const column = await ctx.db.get(task.stepGateStatusId);
  if (!column) return "missing";
  const g = await resolveGate(ctx, task, task.stepGateStatusId);
  return g && g.view.verdict !== "go" ? "pending" : "none";
}

async function enforceOne(
  ctx: MutationCtx,
  task: Doc<"tasks">,
  statusId: Id<"listStatuses">,
  actor: Actor,
): Promise<void> {
  const g = await resolveGate(ctx, task, statusId);
  if (!g) return;
  const { view } = g;
  if (view.verdict === "go") return;
  if (view.waiting && view.state === "ready") {
    if (view.decider === "auto") {
      await recordDecision(ctx, task, g, { type: "system", id: "operate", name: "Operate" }, "go");
      return;
    }
    if (view.decider === "people" && actor.type === "user") {
      await recordDecision(ctx, task, g, actor, "go");
      return;
    }
  }
  const outstanding = describeOutstanding(view);
  if (actor.type === "agent") {
    throw new ConvexError(
      `${outstanding} Call read_gate to see each criterion, and attach_evidence for what you can show. A person decides the gate.`,
    );
  }
  throw new ConvexError(outstanding);
}

/**
 * A task left `fromStatusId`: its gate there has done its job. Coming back
 * is a new round, so the row is superseded rather than reopened.
 */
export async function supersedeOnLeave(
  ctx: MutationCtx,
  taskId: Id<"tasks">,
  fromStatusId: Id<"listStatuses">,
): Promise<void> {
  const row = await openGateRow(ctx, taskId, fromStatusId);
  if (row && row.decision !== undefined) {
    await ctx.db.patch(row._id, { supersededAt: Date.now(), updatedAt: Date.now() });
    await reconcileStepRun(ctx, taskId);
  }
}

/**
 * Whether a status is gated for this task right now. Used where a write
 * would otherwise land a task in a status without passing through
 * `updateTaskCore` (an automation, a create into a column).
 */
export async function isGatedFor(
  ctx: Ctx,
  task: Doc<"tasks">,
  statusId: Id<"listStatuses">,
): Promise<boolean> {
  if ((await stepSignOffFor(ctx, task, statusId)) !== "none") return true;
  const g = await resolveGate(ctx, task, statusId);
  return g !== null && g.view.verdict !== "go";
}

export async function emitGateEvent(
  ctx: MutationCtx,
  task: Doc<"tasks">,
  type: string,
  actor: Actor,
  payload: unknown,
): Promise<void> {
  const list = await ctx.db.get(task.listId);
  if (!list) return;
  const scope = await scopeForList(ctx, list);
  if (!scope) return;
  await emitEvent(ctx, {
    ...scope,
    type,
    actor,
    entityType: "task",
    entityId: task._id,
    entityTitle: task.title,
    listId: task.listId,
    payload,
  });
}

/** The shape every reader gets: the task page, an agent, a board node. */
export function publicGate(g: ResolvedGate) {
  return {
    gateId: g.row?._id ?? null,
    statusId: g.status._id,
    statusName: g.status.name,
    title: g.view.title,
    decider: g.view.decider,
    state: g.view.state,
    verdict: g.view.verdict ?? null,
    decision: g.row?.decision ?? null,
    mustTotal: g.view.mustTotal,
    mustVerified: g.view.mustVerified,
    outstanding: describeOutstanding(g.view),
    criteria: g.view.criteria.map((c) => ({
      id: c.id,
      kind: c.kind,
      label: c.label,
      must: c.must,
      state: c.state,
      have: c.have,
      need: c.need,
      waived: c.waived,
      accepts: c.kind === "evidence" ? c.accepts : undefined,
      verifiedBy: c.verifiedBy ? { type: c.verifiedBy.type, name: c.verifiedBy.name ?? null } : null,
      claimedBy: c.claimedBy ? { type: c.claimedBy.type, name: c.claimedBy.name ?? null } : null,
    })),
    evidence: g.rows.map((e) => ({
      id: e._id,
      criterionId: e.criterionId,
      kind: e.kind,
      result: e.result,
      byType: e.byType,
      byId: e.byId,
      byName: e.byName ?? null,
      verifies: e.verifies ?? null,
      invalidates: e.invalidates ?? null,
      url: e.url ?? null,
      note: e.note ?? null,
      at: e.createdAt,
    })),
  };
}
