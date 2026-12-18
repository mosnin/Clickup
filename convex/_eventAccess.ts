import type { QueryCtx, MutationCtx } from "./_generated/server";
import type { Doc, Id } from "./_generated/dataModel";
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
// Where an event happened is read from the space emitEvent stored on it, and
// for older rows from what it names (its list, task, project, plan or the
// parent of a message). The rule fails closed: when that space cannot be
// worked out any more (the list, task or space was deleted, or the entity type
// is one this file does not know), only the workspace owner sees the event,
// because the owner can open every space in the workspace. Deletion history
// stays readable to the one person it cannot leak to. A new kind of event that
// belongs to the whole workspace is added to WORKSPACE_WIDE on purpose.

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

/** A space id, the whole workspace, or nothing that can be found any more. */
type Where = Id<"spaces"> | "workspace" | null;

export type EventVisibility = (e: Doc<"events">) => Promise<boolean>;

export function eventVisibility(
  ctx: QueryCtx | MutationCtx,
  subject: string,
): EventVisibility {
  const memberOf = new Map<string, Doc<"workspaces"> | null>();
  const spaceOk = new Map<string, boolean | null>();
  const listSpace = new Map<string, Id<"spaces"> | null>();

  /** The workspace, when this person belongs to it. */
  const workspaceFor = async (
    workspaceId: string,
  ): Promise<Doc<"workspaces"> | null> => {
    if (memberOf.has(workspaceId)) return memberOf.get(workspaceId) ?? null;
    const id = ctx.db.normalizeId("workspaces", workspaceId);
    const row = id
      ? await ctx.db
          .query("memberships")
          .withIndex("by_user_and_workspace", (q) =>
            q.eq("userClerkId", subject).eq("workspaceId", id),
          )
          .first()
      : null;
    const workspace = id && row ? await ctx.db.get(id) : null;
    memberOf.set(workspaceId, workspace);
    return workspace;
  };

  /** True or false for a space that exists, null for one that does not. */
  const spaceVisible = async (spaceId: Id<"spaces">): Promise<boolean | null> => {
    const known = spaceOk.get(spaceId);
    if (known !== undefined) return known;
    const space = await ctx.db.get(spaceId);
    const ok = space ? await canAccessSpace(ctx, space, { subject }) : null;
    spaceOk.set(spaceId, ok);
    return ok;
  };

  const spaceOf = (raw: unknown): Where =>
    typeof raw === "string" ? ctx.db.normalizeId("spaces", raw) : null;

  const spaceOfList = async (raw: unknown): Promise<Where> => {
    if (typeof raw !== "string") return null;
    if (listSpace.has(raw)) return listSpace.get(raw) ?? null;
    const id = ctx.db.normalizeId("lists", raw);
    const list = id ? await ctx.db.get(id) : null;
    const space = list ? await getSpaceForList(ctx, list) : null;
    listSpace.set(raw, space?._id ?? null);
    return space?._id ?? null;
  };

  const spaceOfTask = async (raw: unknown): Promise<Where> => {
    const id = typeof raw === "string" ? ctx.db.normalizeId("tasks", raw) : null;
    const task = id ? await ctx.db.get(id) : null;
    return task ? await spaceOfList(task.listId) : null;
  };

  const where = async (e: Doc<"events">): Promise<Where> => {
    if (e.spaceId) return e.spaceId;
    if (e.listId) return await spaceOfList(e.listId);
    const payload = (e.payload ?? {}) as Record<string, unknown>;
    switch (e.entityType) {
      case "task":
        return await spaceOfTask(e.entityId);
      case "list":
        return await spaceOfList(e.entityId);
      case "project": {
        const id = ctx.db.normalizeId("projects", e.entityId);
        const project = id ? await ctx.db.get(id) : null;
        // A deleted project still names the space it lived in.
        return project ? project.spaceId : spaceOf(payload.spaceId);
      }
      case "space":
        return spaceOf(e.entityId);
      case "executionPlan": {
        const id = ctx.db.normalizeId("executionPlans", e.entityId);
        const plan = id ? await ctx.db.get(id) : null;
        return plan ? plan.spaceId : null;
      }
      case "message":
        switch (payload.parentType) {
          case "task":
            return await spaceOfTask(payload.parentId);
          case "space":
            return spaceOf(payload.parentId);
          case "workspace":
          case "channel":
          case "page":
            return "workspace";
          default:
            return null;
        }
      default:
        return WORKSPACE_WIDE.has(e.entityType) ? "workspace" : null;
    }
  };

  return async (e) => {
    // A personal scope is only ever its owner's.
    if (e.scopeType === "user") return e.scopeId === subject;
    const workspace = await workspaceFor(e.scopeId);
    if (!workspace) return false;

    const place = await where(e);
    if (place === "workspace") return true;
    const visible = place ? await spaceVisible(place) : null;
    if (visible !== null) return visible;
    return workspace.ownerClerkId === subject;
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

/**
 * Up to `want` events this person may see, read in order from `rows` and
 * looking at no more than `maxScan` of them. Events they may not see would
 * otherwise use up a fixed window and hide older history they can see; the
 * bound keeps a scope full of private work from costing an unbounded read.
 */
export async function takeVisible(
  visible: EventVisibility,
  rows: AsyncIterable<Doc<"events">>,
  want: number,
  maxScan: number,
): Promise<Doc<"events">[]> {
  const out: Doc<"events">[] = [];
  if (want <= 0) return out;
  let read = 0;
  for await (const e of rows) {
    if (await visible(e)) out.push(e);
    if (out.length >= want || ++read >= maxScan) break;
  }
  return out;
}
