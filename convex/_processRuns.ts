import type { Doc } from "./_generated/dataModel";
import type { MutationCtx, QueryCtx } from "./_generated/server";
import type { Actor } from "./_agentAuth";
import { emitEvent, scopeForList } from "./events";
import { instanceProgress } from "../src/lib/process";

// The one place a process run changes state on its own: when its last step
// finishes. `updateTaskCore` calls it after a task completes, so a run ends
// however its last step was finished (a person on the board, an agent over
// MCP, an automation), through the same core. Kept apart from processes.ts so
// tasks.ts can call it without importing the module that imports tasks.ts.

type Ctx = QueryCtx | MutationCtx;

/** Each step's status category, in step order; undefined for a step whose task is gone. */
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
    out.push(status?.category ?? "open");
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

export async function finishRunIfDone(
  ctx: MutationCtx,
  task: Doc<"tasks">,
  actor: Actor,
): Promise<void> {
  if (!task.processInstanceId) return;
  const run = await ctx.db.get(task.processInstanceId);
  if (!run || run.status !== "running") return;
  if (!instanceProgress(await stepCategories(ctx, run)).finished) return;
  await ctx.db.patch(run._id, { status: "completed", completedAt: Date.now() });
  await emitRunEvent(ctx, { ...run, status: "completed" }, "process_instance.completed", actor);
}
