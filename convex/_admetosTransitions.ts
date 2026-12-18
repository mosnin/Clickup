import type { Doc } from "./_generated/dataModel";
import type { QueryCtx } from "./_generated/server";
import { getProjectForList, getSpaceForList } from "./_authz";

type Source = Pick<
  Doc<"events">,
  "type" | "scopeId" | "scopeType" | "entityId" | "spaceId" | "listId"
>;

// Public workspace transitions are checked both at enqueue and when a
// delivery is read. A retry must still belong to the original installation.
export async function transitionVisible(
  ctx: QueryCtx,
  event: Source,
  orgId?: string,
) {
  const sprint =
    event.type === "sprint.created" ||
    event.type === "sprint.started" ||
    event.type === "sprint.completed";
  const scoped =
    event.type === "task.assigned" ||
    event.type === "task.status_changed" ||
    event.type === "task.deleted" ||
    event.type === "process_instance.canceled";
  if (!sprint && !scoped) return true;
  if (event.scopeType !== "workspace") return false;
  const workspaceId = ctx.db.normalizeId("workspaces", event.scopeId);
  if (!workspaceId) return false;
  if (
    orgId !== undefined &&
    (await ctx.db.get(workspaceId))?.admetosOrgId !== orgId
  )
    return false;
  if (sprint) {
    const id = ctx.db.normalizeId("sprints", event.entityId);
    return !!id && (await ctx.db.get(id))?.workspaceId === workspaceId;
  }
  if (!event.listId || !event.spaceId) return false;
  const list = await ctx.db.get(event.listId);
  if (!list) return false;
  const space = await getSpaceForList(ctx, list);
  if (
    !space ||
    space._id !== event.spaceId ||
    space.parentType !== "workspace" ||
    space.parentId !== workspaceId ||
    space.private ||
    space.archivedAt !== undefined
  )
    return false;
  if ((await getProjectForList(ctx, list))?.archivedAt !== undefined)
    return false;
  if (event.type === "task.deleted") return true;
  if (event.type === "process_instance.canceled") {
    const id = ctx.db.normalizeId("processInstances", event.entityId);
    return !!id && (await ctx.db.get(id))?.listId === list._id;
  }
  const id = ctx.db.normalizeId("tasks", event.entityId);
  return !!id && (await ctx.db.get(id))?.listId === list._id;
}
