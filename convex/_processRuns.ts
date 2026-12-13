import type { Doc, Id } from "./_generated/dataModel";
import type { MutationCtx, QueryCtx } from "./_generated/server";
import type { Actor } from "./_agentAuth";
import { emitEvent, scopeForList } from "./events";
import { instanceProgress } from "../src/lib/process";
import { stepSignOffState } from "./_gates";

// The one place a process run changes state on its own: when its last step
// is out of the way. Every path that can change whether a step is done calls
// `reconcileRun` (starting a run, updateTaskCore, removeTaskCore, and a
// list's statuses being recategorised or removed), so a run ends however its
// last step was finished. Kept apart from processes.ts so
// tasks.ts can call it without importing the module that imports tasks.ts.

type Ctx = QueryCtx | MutationCtx;

/**
 * Each step's status category, in step order; undefined for a step whose
 * task is gone, and "awaiting_sign_off" for one in a complete column whose
 * sign-off has not been given.
 */
export async function stepCategories(
  ctx: Ctx,
  run: Doc<"processInstances">,
): Promise<(string | undefined)[]> {
  const out: (string | undefined)[] = [];
  for (const id of run.stepTaskIds) {
    const task = await ctx.db.get(id);
    if (!task) {
      out.push(undefined);
      continue;
    }
    const status = await ctx.db.get(task.statusId);
    const category = status?.category ?? "open";
    // In a finished column without the sign-off it needs (an automation or a
    // recategorised column put it there): not done, and said so.
    out.push(
      category === "complete" && (await stepSignOffState(ctx, task)) !== "none"
        ? "awaiting_sign_off"
        : category,
    );
  }
  return out;
}

/** A process run's event, on its list's scope. Only the ids and the run's name go in the payload. */
export async function emitRunEvent(
  ctx: MutationCtx,
  run: Doc<"processInstances">,
  type: "process_instance.started" | "process_instance.completed" | "process_instance.canceled",
  actor: Actor,
): Promise<void> {
  const list = await ctx.db.get(run.listId);
  if (!list) return;
  const scope = await scopeForList(ctx, list);
  if (!scope) return;
  await emitEvent(ctx, {
    ...scope,
    type,
    actor,
    entityType: "process_instance",
    entityId: run._id,
    entityTitle: run.title,
    listId: run.listId,
    payload: {
      processId: run.processId,
      steps: run.stepTaskIds.length,
      ...(run.sourceUrn ? { sourceUrn: run.sourceUrn } : {}),
      ...(run.sourceVersion ? { sourceVersion: run.sourceVersion } : {}),
    },
  });
}

/**
 * The one reconcile: a running run whose every step is out of the way
 * (complete, closed or deleted) becomes completed, and says so once. It only
 * ever moves running to completed, so calling it from every path that can
 * change whether a step is done is safe and idempotent. A run still being
 * assembled (no steps recorded yet) is never finished here.
 */
export async function reconcileRun(
  ctx: MutationCtx,
  runId: Id<"processInstances">,
  actor: Actor,
): Promise<void> {
  const run = await ctx.db.get(runId);
  if (!run || run.status !== "running" || run.stepTaskIds.length === 0) return;
  if (!instanceProgress(await stepCategories(ctx, run)).finished) return;
  await ctx.db.patch(run._id, { status: "completed", completedAt: Date.now() });
  await emitRunEvent(ctx, { ...run, status: "completed" }, "process_instance.completed", actor);
}

/** After a task changed or went: reconcile the run it is a step of, if any. */
export async function finishRunIfDone(
  ctx: MutationCtx,
  task: Doc<"tasks">,
  actor: Actor,
): Promise<void> {
  if (task.processInstanceId) await reconcileRun(ctx, task.processInstanceId, actor);
}

/**
 * After a list's columns changed meaning (a status recategorised, or removed
 * with its tasks moved): reconcile every running run in that list.
 */
export async function reconcileRunsInList(
  ctx: MutationCtx,
  listId: Id<"lists">,
  actor: Actor,
): Promise<void> {
  const runs = await ctx.db
    .query("processInstances")
    .withIndex("by_list", (q) => q.eq("listId", listId))
    .collect();
  for (const run of runs) {
    if (run.status === "running") await reconcileRun(ctx, run._id, actor);
  }
}
