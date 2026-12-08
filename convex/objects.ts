import { v } from "convex/values";
import { query } from "./_generated/server";
import type { QueryCtx } from "./_generated/server";
import type { Id } from "./_generated/dataModel";
import {
  requireMessageParentAccess,
  requireProjectAccess,
  requireScopeAccess,
  requireTaskAccess,
} from "./_authz";

// Where an Operate record opens, from its id alone.
//
// The manifest's `objects` (public/.well-known/admetos-app.json) give every
// other Admetos app one URL per record, with exactly one {id}. Most of
// Operate's pages need more than the id (a task lives under its list, a plan
// node under its project), so those URLs are /dashboard/o/<kind>/<id> and
// this query answers where that is. Access-checked like the record itself:
// a record the reader cannot open answers null, the same as one that does
// not exist, because existence is information.

const taskHref = (listId: string, taskId: string) =>
  `/dashboard/l/${listId}/t/${taskId}`;

async function locateTask(ctx: QueryCtx, id: string): Promise<string | null> {
  const taskId = ctx.db.normalizeId("tasks", id);
  if (!taskId) return null;
  const { task } = await requireTaskAccess(ctx, taskId);
  return taskHref(task.listId, task._id);
}

async function locateComment(ctx: QueryCtx, id: string): Promise<string | null> {
  const messageId = ctx.db.normalizeId("messages", id);
  const message = messageId ? await ctx.db.get(messageId) : null;
  if (!message) return null;
  const { parentType, parentId } = message;
  if (parentType === "task") return await locateTask(ctx, parentId);
  await requireMessageParentAccess(ctx, parentType, parentId);
  switch (parentType) {
    case "page":
      return `/dashboard/pages/${parentId}`;
    case "workspace":
      return `/dashboard/w/${parentId}?tab=chat`;
    case "space":
      return `/dashboard/s/${parentId}`;
    case "channel":
      return await locateChannel(ctx, parentId);
  }
}

async function locateChannel(ctx: QueryCtx, id: string): Promise<string | null> {
  const channelId = ctx.db.normalizeId("channels", id);
  const channel = channelId ? await ctx.db.get(channelId) : null;
  if (!channel) return null;
  await requireScopeAccess(ctx, channel);
  return channel.scopeType === "workspace"
    ? `/dashboard/w/${channel.scopeId}?tab=chat&channel=${channel._id}`
    : null;
}

async function locateRun(ctx: QueryCtx, id: string): Promise<string | null> {
  const runId = ctx.db.normalizeId("agentRuns", id);
  const run = runId ? await ctx.db.get(runId) : null;
  if (!run) return null;
  // A run of a task is watched on the task (RunTheater); otherwise it is
  // part of its agent's record.
  if (run.taskId) return await locateTask(ctx, run.taskId);
  const agent = await ctx.db.get(run.agentId);
  if (!agent) return null;
  await requireScopeAccess(ctx, {
    scopeType: agent.parentType,
    scopeId: agent.parentId,
  });
  return `/dashboard/agents/${agent._id}`;
}

async function locatePlanNode(
  ctx: QueryCtx,
  id: string,
  kind: "question" | "decision",
): Promise<string | null> {
  const nodeId = ctx.db.normalizeId("planNodes", id);
  const node = nodeId ? await ctx.db.get(nodeId) : null;
  if (!node || node.kind !== kind) return null;
  await requireProjectAccess(ctx, node.projectId as Id<"projects">);
  return `/dashboard/p/${node.projectId}/plan`;
}

export const locate = query({
  args: { kind: v.string(), id: v.string() },
  handler: async (ctx, { kind, id }): Promise<string | null> => {
    try {
      switch (kind) {
        case "task":
          return await locateTask(ctx, id);
        case "comment":
          return await locateComment(ctx, id);
        case "channel":
          return await locateChannel(ctx, id);
        case "run":
          return await locateRun(ctx, id);
        case "question":
        case "decision":
          return await locatePlanNode(ctx, id, kind);
        case "claim": {
          // A correction (ADR 0056): `correction.<kind>.<decision|task>.<id>`,
          // opened where the corrected work is.
          const corr = /^correction\.(?:reject|revert)\.(decision|task)\.(.+)$/.exec(id);
          if (corr) return corr[1] === "task" ? await locateTask(ctx, corr[2]!) : await locatePlanNode(ctx, corr[2]!, "decision");
          // `<decisionId>.<madeAt>` (convex/_admetosClaims.ts): a claim is
          // read on the plan of the decision it was made about.
          return await locatePlanNode(ctx, id.split(".")[0] ?? "", "decision");
        }
        default:
          return null;
      }
    } catch {
      // Forbidden and not found read the same from outside.
      return null;
    }
  },
});
