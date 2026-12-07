import type { MutationCtx } from "./_generated/server";
import type { Doc, Id } from "./_generated/dataModel";
import type { Actor } from "./_agentAuth";
import { createTaskCore } from "./tasks";
import { seedDefaultStatuses } from "./listStatuses";
import type { ActionItem } from "./_admetosInbound";

// Work that arrives from another Admetos app becomes an ordinary Operate task.
//
// It goes through createTaskCore like every other task, so automations,
// routing, rollups, notifications and Operate's own `task.created` event
// behave exactly as if someone had typed it; the only difference is a system
// actor naming where it came from. It lands in the workspace's Inbox list:
// the first shared space's list of that name, made the first time it is
// needed, because an arrival nobody can find is an arrival that did not
// happen, and guessing a project from a meeting title would be worse.

export const PODIUM_ACTOR: Actor = { type: "system", id: "podium", name: "Podium" };
/** A tool call Govern holds for approval (Admetos ADR 0026). */
export const GOVERN_ACTOR: Actor = { type: "system", id: "govern", name: "Govern" };

const INBOX = "Inbox";

/** The space work lands in: the first shared, live space, else a new HQ. */
async function homeSpace(
  ctx: MutationCtx,
  workspaceId: Id<"workspaces">,
): Promise<Doc<"spaces">> {
  const spaces = (
    await ctx.db
      .query("spaces")
      .withIndex("by_parent", (q) =>
        q.eq("parentType", "workspace").eq("parentId", workspaceId),
      )
      .collect()
  ).sort((a, b) => a.position - b.position);
  // A private space would hide the task from most of the team it was meant for.
  const open = spaces.find((s) => !s.private && s.archivedAt === undefined);
  if (open) return open;
  const id = await ctx.db.insert("spaces", {
    name: "HQ",
    color: "#a9c6f2",
    parentType: "workspace",
    parentId: workspaceId,
    position: spaces.reduce((max, s) => Math.max(max, s.position + 1), 0),
    createdAt: Date.now(),
  });
  return (await ctx.db.get(id))!;
}

export async function findOrCreateInboxList(
  ctx: MutationCtx,
  workspaceId: Id<"workspaces">,
): Promise<Id<"lists">> {
  const space = await homeSpace(ctx, workspaceId);
  const lists = await ctx.db
    .query("lists")
    .withIndex("by_parent", (q) =>
      q.eq("parentType", "space").eq("parentId", space._id),
    )
    .collect();
  const existing = lists.find((l) => l.name === INBOX);
  if (existing) return existing._id;
  const listId = await ctx.db.insert("lists", {
    name: INBOX,
    parentType: "space",
    parentId: space._id,
    position: lists.reduce((max, l) => Math.max(max, l.position + 1), 0),
    createdAt: Date.now(),
  });
  await seedDefaultStatuses(ctx, listId, space.defaultStatuses);
  return listId;
}

/** The workspace a task lives in, or null for personal space and orphans. */
async function workspaceOfTask(
  ctx: MutationCtx,
  task: Doc<"tasks">,
): Promise<string | null> {
  const list = await ctx.db.get(task.listId);
  if (!list) return null;
  let spaceId: Id<"spaces"> | null = null;
  if (list.parentType === "space") spaceId = list.parentId as Id<"spaces">;
  else if (list.parentType === "project") {
    const project = await ctx.db.get(list.parentId as Id<"projects">);
    spaceId = project?.spaceId ?? null;
  }
  const space = spaceId ? await ctx.db.get(spaceId) : null;
  return space?.parentType === "workspace" ? space.parentId : null;
}

/**
 * One action item, one task per workspace. A second delivery (a new event id
 * for the same item, which per-event dedupe cannot catch) finds the first
 * task by its source URN and does nothing. Another workspace holding a task
 * from the same URN is not this workspace's task. A held tool call arrives
 * the same way, with `approvalsRequired`: its task waits on approval and
 * names Govern as its author.
 */
export async function createTaskFromActionItem(
  ctx: MutationCtx,
  workspaceId: Id<"workspaces">,
  item: Omit<ActionItem, "links"> & {
    links: { rel: string; urn: string; is?: string; title?: string }[];
  },
): Promise<{ taskId: Id<"tasks">; created: boolean }> {
  const same = await ctx.db
    .query("tasks")
    .withIndex("by_source_urn", (q) => q.eq("sourceUrn", item.sourceUrn))
    .collect();
  for (const task of same) {
    if ((await workspaceOfTask(ctx, task)) === workspaceId) {
      return { taskId: task._id, created: false };
    }
  }
  const listId = await findOrCreateInboxList(ctx, workspaceId);
  const held = item.approvalsRequired !== undefined;
  const taskId = await createTaskCore(
    ctx,
    {
      listId,
      title: item.title,
      description: item.description,
      dueDate: item.due,
      source: { urn: item.sourceUrn, links: item.links },
      ...(held ? { requiresApproval: true } : {}),
    },
    held ? GOVERN_ACTOR : PODIUM_ACTOR,
  );
  if (held && item.approvalsRequired! > 1) {
    await ctx.db.patch(taskId, { approvalsRequired: item.approvalsRequired });
  }
  return { taskId, created: true };
}
