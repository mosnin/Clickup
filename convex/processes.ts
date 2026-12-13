import { ConvexError, v } from "convex/values";
import { mutation, query } from "./_generated/server";
import type { MutationCtx, QueryCtx } from "./_generated/server";
import type { Doc, Id } from "./_generated/dataModel";
import type { Actor } from "./_agentAuth";
import { requireListAccess } from "./_authz";
import { userActor } from "./events";
import { createTaskCore, updateTaskCore } from "./tasks";
import { requestGateCore } from "./gates";
import { statusGate } from "./_gates";
import { emitRunEvent, reconcileRun, stepCategories } from "./_processRuns";
import {
  instanceProgress,
  normalizeProcessName,
  normalizeSource,
  normalizeSteps,
  MAX_NAME,
  MAX_STEP_DESCRIPTION,
} from "../src/lib/process";

// Processes as objects (src/lib/process.ts holds the rules). The cores here
// take an explicit Actor, so the people-facing functions below and the agent
// API (agentApi.ts) run the same code; a run's steps are made by
// createTaskCore and its gates raised by requestGateCore, never by a second
// path of their own.

type Ctx = QueryCtx | MutationCtx;

function unwrap<T>(r: { ok: true; value: T } | { ok: false; reason: string }): T {
  if (!r.ok) throw new ConvexError(r.reason);
  return r.value;
}

function cleanDescription(value: string | undefined): string | undefined {
  const d = value?.trim().slice(0, MAX_STEP_DESCRIPTION);
  return d ? d : undefined;
}

export type ProcessInput = {
  name: string;
  description?: string;
  steps: unknown;
  sourceUrn?: string;
  sourceVersion?: string;
};

export async function createProcessCore(
  ctx: MutationCtx,
  listId: Id<"lists">,
  input: ProcessInput,
  actor: Actor,
): Promise<Id<"processes">> {
  const name = unwrap(normalizeProcessName(input.name));
  const steps = unwrap(normalizeSteps(input.steps));
  const source = unwrap(normalizeSource(input.sourceUrn, input.sourceVersion));
  const now = Date.now();
  return await ctx.db.insert("processes", {
    listId,
    name,
    description: cleanDescription(input.description),
    steps,
    sourceUrn: source?.urn,
    sourceVersion: source?.version,
    createdByType: actor.type,
    createdById: actor.id,
    createdAt: now,
    updatedAt: now,
  });
}

/**
 * A new version of a definition: it replaces what is given and keeps the
 * rest. Runs already started keep the steps they were made with.
 */
export async function updateProcessCore(
  ctx: MutationCtx,
  process: Doc<"processes">,
  input: Partial<ProcessInput>,
): Promise<void> {
  const patch: Partial<Doc<"processes">> = { updatedAt: Date.now() };
  if (input.name !== undefined) patch.name = unwrap(normalizeProcessName(input.name));
  if (input.description !== undefined) patch.description = cleanDescription(input.description);
  if (input.steps !== undefined) patch.steps = unwrap(normalizeSteps(input.steps));
  if (input.sourceUrn !== undefined || input.sourceVersion !== undefined) {
    const source = unwrap(
      normalizeSource(
        input.sourceUrn ?? process.sourceUrn,
        input.sourceVersion ?? (input.sourceUrn !== undefined ? undefined : process.sourceVersion),
      ),
    );
    patch.sourceUrn = source?.urn;
    patch.sourceVersion = source?.version;
  }
  await ctx.db.patch(process._id, patch);
}

export async function deleteProcessCore(
  ctx: MutationCtx,
  process: Doc<"processes">,
): Promise<void> {
  const runs = await ctx.db
    .query("processInstances")
    .withIndex("by_process", (q) => q.eq("processId", process._id))
    .collect();
  if (runs.some((r) => r.status === "running")) {
    throw new ConvexError("This process has a run in progress. Finish or cancel it first.");
  }
  // Past runs stay: they copied the name and source they ran under.
  await ctx.db.delete(process._id);
}

/** The column a step's gate guards: the list's first done column. */
async function doneColumn(ctx: Ctx, listId: Id<"lists">): Promise<Doc<"listStatuses"> | null> {
  const statuses = await ctx.db
    .query("listStatuses")
    .withIndex("by_list", (q) => q.eq("listId", listId))
    .collect();
  return (
    statuses
      .sort((a, b) => a.position - b.position)
      .find((s) => s.category === "complete") ?? null
  );
}

/**
 * One run: a task per step, in order, each waiting on the one before it, and
 * each step's gate raised on its way into the done column. Where that column
 * has a gate of its own, the column's gate is the step's gate.
 */
export async function startProcessCore(
  ctx: MutationCtx,
  process: Doc<"processes">,
  title: string | undefined,
  actor: Actor,
): Promise<Id<"processInstances">> {
  const runTitle = title?.trim().slice(0, MAX_NAME) || process.name;
  const done = await doneColumn(ctx, process.listId);
  // A step's sign-off is raised on the way into the done column. With no
  // such column there is nowhere to raise it, and a run made anyway could be
  // finished without the people the definition names: refuse instead.
  if (!done && process.steps.some((step) => step.gate)) {
    throw new ConvexError(
      "This list has no complete status to hold the steps' sign-offs. Add one, then start the run.",
    );
  }
  const columnGated = done ? statusGate(done) !== null : false;
  const runId = await ctx.db.insert("processInstances", {
    processId: process._id,
    listId: process.listId,
    title: runTitle,
    status: "running",
    stepTaskIds: [],
    sourceUrn: process.sourceUrn,
    sourceVersion: process.sourceVersion,
    startedByType: actor.type,
    startedById: actor.id,
    startedAt: Date.now(),
  });
  const stepTaskIds: Id<"tasks">[] = [];
  for (const step of process.steps) {
    const previous = stepTaskIds[stepTaskIds.length - 1];
    const gate = step.gate as { title: string; criteria: unknown } | undefined;
    // The step's sign-off is installed as part of creating its task, before
    // any creation automation can move it (automations never carry a task
    // through a gate, so the gate has to exist first).
    const taskId = await createTaskCore(
      ctx,
      {
        listId: process.listId,
        title: step.title,
        description: step.description,
        blockedByTaskIds: previous ? [previous] : undefined,
        processInstanceId: runId,
        stepGateStatusId: gate && done ? done._id : undefined,
        beforeAutomations:
          gate && done && !columnGated
            ? async (task) => {
                await requestGateCore(
                  ctx,
                  task,
                  { statusId: done._id, title: gate.title, criteria: gate.criteria },
                  actor,
                );
              }
            : undefined,
      },
      actor,
    );
    stepTaskIds.push(taskId);
  }
  await ctx.db.patch(runId, { stepTaskIds });
  const run = (await ctx.db.get(runId))!;
  await emitRunEvent(ctx, run, "process_instance.started", actor);
  // Steps can be born done (an automation, or a list with only finished
  // columns): the run is then finished as soon as it starts.
  await reconcileRun(ctx, runId, actor);
  return runId;
}

/**
 * Stop a run: its unfinished steps move to the list's first closed column
 * through updateTaskCore (closing is never an approval), and the run is
 * marked canceled. A refusal on any step refuses the whole cancel.
 */
export async function cancelRunCore(
  ctx: MutationCtx,
  run: Doc<"processInstances">,
  actor: Actor,
): Promise<void> {
  if (run.status !== "running") {
    throw new ConvexError(`This run is already ${run.status}.`);
  }
  const statuses = await ctx.db
    .query("listStatuses")
    .withIndex("by_list", (q) => q.eq("listId", run.listId))
    .collect();
  const closed = statuses
    .sort((a, b) => a.position - b.position)
    .find((s) => s.category === "closed");
  const open: Id<"tasks">[] = [];
  for (const id of run.stepTaskIds) {
    const task = await ctx.db.get(id);
    if (!task) continue;
    const status = await ctx.db.get(task.statusId);
    if (status?.category === "complete" || status?.category === "closed") continue;
    open.push(id);
  }
  // A run whose steps would stay open cannot honestly read as stopped.
  if (open.length > 0 && !closed) {
    throw new ConvexError(
      "This list has no closed status to put the open steps in. Add one, then stop the run.",
    );
  }
  // Canceled first, so closing the last open step cannot read as the run
  // finishing (finishRunIfDone only finishes a running run).
  await ctx.db.patch(run._id, { status: "canceled", canceledAt: Date.now() });
  for (const id of open) {
    await updateTaskCore(ctx, { taskId: id, statusId: closed!._id }, actor);
  }
  await emitRunEvent(ctx, { ...run, status: "canceled" }, "process_instance.canceled", actor);
}

// ── Views ────────────────────────────────────────────────────────────────

export function processView(p: Doc<"processes">) {
  return {
    processId: p._id,
    listId: p.listId,
    name: p.name,
    description: p.description ?? null,
    steps: p.steps.map((s) => ({
      title: s.title,
      description: s.description ?? null,
      gate: s.gate ? { title: (s.gate as { title: string }).title, criteria: (s.gate as { criteria: unknown }).criteria } : null,
    })),
    sourceUrn: p.sourceUrn ?? null,
    sourceVersion: p.sourceVersion ?? null,
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
  };
}

export async function runView(ctx: Ctx, run: Doc<"processInstances">) {
  const categories = await stepCategories(ctx, run);
  const steps = [];
  for (let i = 0; i < run.stepTaskIds.length; i++) {
    const task = await ctx.db.get(run.stepTaskIds[i]);
    const status = task ? await ctx.db.get(task.statusId) : null;
    steps.push({
      taskId: run.stepTaskIds[i],
      title: task?.title ?? null,
      status: status?.name ?? null,
      category: categories[i] ?? null,
    });
  }
  const progress = instanceProgress(categories);
  return {
    instanceId: run._id,
    processId: run.processId,
    listId: run.listId,
    title: run.title,
    status: run.status,
    done: progress.done,
    total: progress.total,
    steps,
    sourceUrn: run.sourceUrn ?? null,
    sourceVersion: run.sourceVersion ?? null,
    startedAt: run.startedAt,
    completedAt: run.completedAt ?? null,
    canceledAt: run.canceledAt ?? null,
  };
}

export async function runsOf(ctx: Ctx, processId: Id<"processes">, limit = 10) {
  const runs = await ctx.db
    .query("processInstances")
    .withIndex("by_process", (q) => q.eq("processId", processId))
    .order("desc")
    .take(limit);
  return await Promise.all(runs.map((r) => runView(ctx, r)));
}

// ── People ───────────────────────────────────────────────────────────────

const stepValidator = v.object({
  title: v.string(),
  description: v.optional(v.string()),
  gate: v.optional(v.any()),
});

async function requireProcess(ctx: Ctx, processId: Id<"processes">) {
  const process = await ctx.db.get(processId);
  if (!process) throw new ConvexError("Process not found");
  const { identity } = await requireListAccess(ctx, process.listId);
  return { process, identity };
}

async function requireRun(ctx: Ctx, instanceId: Id<"processInstances">) {
  const run = await ctx.db.get(instanceId);
  if (!run) throw new ConvexError("Run not found");
  const { identity } = await requireListAccess(ctx, run.listId);
  return { run, identity };
}

export const forList = query({
  args: { listId: v.id("lists") },
  handler: async (ctx, { listId }) => {
    await requireListAccess(ctx, listId);
    const processes = await ctx.db
      .query("processes")
      .withIndex("by_list", (q) => q.eq("listId", listId))
      .collect();
    return await Promise.all(
      processes.map(async (p) => ({ ...processView(p), runs: await runsOf(ctx, p._id, 5) })),
    );
  },
});

export const get = query({
  args: { processId: v.id("processes") },
  handler: async (ctx, { processId }) => {
    const { process } = await requireProcess(ctx, processId);
    return { ...processView(process), runs: await runsOf(ctx, process._id) };
  },
});

export const getRun = query({
  args: { instanceId: v.id("processInstances") },
  handler: async (ctx, { instanceId }) => {
    const { run } = await requireRun(ctx, instanceId);
    return await runView(ctx, run);
  },
});

export const create = mutation({
  args: {
    listId: v.id("lists"),
    name: v.string(),
    description: v.optional(v.string()),
    steps: v.array(stepValidator),
    sourceUrn: v.optional(v.string()),
    sourceVersion: v.optional(v.string()),
  },
  handler: async (ctx, { listId, ...input }) => {
    const { identity } = await requireListAccess(ctx, listId);
    return await createProcessCore(ctx, listId, input, await userActor(ctx, identity.subject));
  },
});

export const update = mutation({
  args: {
    processId: v.id("processes"),
    name: v.optional(v.string()),
    description: v.optional(v.string()),
    steps: v.optional(v.array(stepValidator)),
    sourceUrn: v.optional(v.string()),
    sourceVersion: v.optional(v.string()),
  },
  handler: async (ctx, { processId, ...input }) => {
    const { process } = await requireProcess(ctx, processId);
    await updateProcessCore(ctx, process, input);
  },
});

export const remove = mutation({
  args: { processId: v.id("processes") },
  handler: async (ctx, { processId }) => {
    const { process } = await requireProcess(ctx, processId);
    await deleteProcessCore(ctx, process);
  },
});

export const start = mutation({
  args: { processId: v.id("processes"), title: v.optional(v.string()) },
  handler: async (ctx, { processId, title }) => {
    const { process, identity } = await requireProcess(ctx, processId);
    return await startProcessCore(ctx, process, title, await userActor(ctx, identity.subject));
  },
});

export const cancelRun = mutation({
  args: { instanceId: v.id("processInstances") },
  handler: async (ctx, { instanceId }) => {
    const { run, identity } = await requireRun(ctx, instanceId);
    await cancelRunCore(ctx, run, await userActor(ctx, identity.subject));
  },
});
