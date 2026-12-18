import type { QueryCtx, MutationCtx } from "./_generated/server";
import type { Doc } from "./_generated/dataModel";
import { canAccessSpace, getSpaceForList } from "./_authz";

// Whether a person may see one row of the activity log.
//
// An event is scoped to a workspace, but much of what happens in a workspace
// happens inside a space, and a private space is closed to members who are not
// in it. The event row carries the thing's title (a task, a project, a plan
// question's text), so reading a workspace's events by scope alone shows a
// member the titles of work they cannot open. Every surface that shows events
// to a person (Home's ticker, the activity feed, an agent's page, an activity
// panel) asks this first.
//
// The rule fails closed: an event that belongs to a space is shown only when
// that space can be found and the person can open it, and an entity type this
// file does not know is not shown at all. A new kind of event that should be
// visible to the whole workspace is added to WORKSPACE_WIDE on purpose.

/** Entity types whose events are about the workspace, not anything in a space. */
const WORKSPACE_WIDE = new Set([
  "agent",
  "member",
  "workspace",
  "sprint",
  "goal",
  "roadmap",
  "channel",
  // Pages live in a workspace's scope, not in a space.
  "page",
]);

export type EventVisibility = (e: Doc<"events">) => Promise<boolean>;

export function eventVisibility(
  ctx: QueryCtx | MutationCtx,
  subject: string,
): EventVisibility {
  const memberOf = new Map<string, boolean>();
  const spaceOk = new Map<string, boolean>();
  const listOk = new Map<string, boolean>();

  const isMember = async (workspaceId: string): Promise<boolean> => {
    const known = memberOf.get(workspaceId);
    if (known !== undefined) return known;
    const id = ctx.db.normalizeId("workspaces", workspaceId);
    const row = id
      ? await ctx.db
          .query("memberships")
          .withIndex("by_user_and_workspace", (q) =>
            q.eq("userClerkId", subject).eq("workspaceId", id),
          )
          .first()
      : null;
    memberOf.set(workspaceId, row !== null);
    return row !== null;
  };

  const spaceVisible = async (raw: unknown): Promise<boolean> => {
    if (typeof raw !== "string") return false;
    const known = spaceOk.get(raw);
    if (known !== undefined) return known;
    const id = ctx.db.normalizeId("spaces", raw);
    const space = id ? await ctx.db.get(id) : null;
    const ok = space !== null && (await canAccessSpace(ctx, space, { subject }));
    spaceOk.set(raw, ok);
    return ok;
  };

  const listVisible = async (raw: unknown): Promise<boolean> => {
    if (typeof raw !== "string") return false;
    const known = listOk.get(raw);
    if (known !== undefined) return known;
    const id = ctx.db.normalizeId("lists", raw);
    const list = id ? await ctx.db.get(id) : null;
    const space = list ? await getSpaceForList(ctx, list) : null;
    const ok = space !== null && (await spaceVisible(space._id));
    listOk.set(raw, ok);
    return ok;
  };

  const taskVisible = async (raw: unknown): Promise<boolean> => {
    if (typeof raw !== "string") return false;
    const id = ctx.db.normalizeId("tasks", raw);
    const task = id ? await ctx.db.get(id) : null;
    return task !== null && (await listVisible(task.listId));
  };

  const projectVisible = async (
    raw: unknown,
    fallbackSpaceId: unknown,
  ): Promise<boolean> => {
    const id = typeof raw === "string" ? ctx.db.normalizeId("projects", raw) : null;
    const project = id ? await ctx.db.get(id) : null;
    // A deleted project still has the space it lived in on its events.
    return await spaceVisible(project ? project.spaceId : fallbackSpaceId);
  };

  return async (e) => {
    // A personal scope is only ever its owner's.
    if (e.scopeType === "user") return e.scopeId === subject;
    if (!(await isMember(e.scopeId))) return false;

    if (e.listId) return await listVisible(e.listId);

    const payload = (e.payload ?? {}) as Record<string, unknown>;
    switch (e.entityType) {
      case "task":
        return await taskVisible(e.entityId);
      case "list":
        return await listVisible(e.entityId);
      case "project":
        return await projectVisible(e.entityId, payload.spaceId);
      case "space":
        return await spaceVisible(e.entityId);
      case "executionPlan": {
        const id = ctx.db.normalizeId("executionPlans", e.entityId);
        const plan = id ? await ctx.db.get(id) : null;
        return plan !== null && (await spaceVisible(plan.spaceId));
      }
      case "message":
        switch (payload.parentType) {
          case "task":
            return await taskVisible(payload.parentId);
          case "space":
            return await spaceVisible(payload.parentId);
          case "workspace":
          case "channel":
          case "page":
            return true;
          default:
            return false;
        }
      default:
        return WORKSPACE_WIDE.has(e.entityType);
    }
  };
}

/** The events a person may see, in the order given. */
export async function visibleEvents(
  ctx: QueryCtx | MutationCtx,
  subject: string,
  events: Doc<"events">[],
): Promise<Doc<"events">[]> {
  const visible = eventVisibility(ctx, subject);
  const out: Doc<"events">[] = [];
  for (const e of events) if (await visible(e)) out.push(e);
  return out;
}
