import type { MutationCtx } from "./_generated/server";
import type { Doc, Id } from "./_generated/dataModel";
import { internal } from "./_generated/api";
import { notify } from "./notificationCenter";
import type { Actor } from "./_agentAuth";
import { createTaskCore, updateTaskCore } from "./tasks";
import { seedDefaultStatuses } from "./listStatuses";
import { adminsDescription, heldDescription, type ActionItem, type CallApprovalEscalation } from "./_admetosInbound";
import { teamName, workspaceOfTask } from "./_admetosTeams";
import {
  awaitingApproval,
  callApprovalGranted,
  mergeCallApproval,
  type CallApprovalStatus,
} from "../src/lib/call-approval";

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
  // Only people in a named team may approve (ADR 0044); the description says which.
  let description = item.description;
  if (held && item.approverTeamId) {
    description = heldDescription(
      item.approvalsRequired!,
      item.sourceUrn,
      await teamName(ctx, workspaceId, item.approverTeamId),
    );
  }
  const taskId = await createTaskCore(
    ctx,
    {
      listId,
      title: item.title,
      description,
      dueDate: item.due,
      source: { urn: item.sourceUrn, links: item.links },
      ...(held ? { requiresApproval: true } : {}),
    },
    held ? GOVERN_ACTOR : PODIUM_ACTOR,
  );
  if (held && item.approvalsRequired! > 1) {
    await ctx.db.patch(taskId, { approvalsRequired: item.approvalsRequired });
  }
  if (held && item.approverTeamId) {
    await ctx.db.patch(taskId, { approverTeamId: item.approverTeamId });
  }
  if (held) {
    // Govern escalated or settled the call before its request reached us:
    // apply that now, so the task ends where it would have had the events
    // come in order (escalated first: a settled call is never escalated).
    const early = await earlyOutcome(ctx, workspaceId, item.sourceUrn);
    if (early) {
      await ctx.db.delete(early._id);
      if (early.escalatedFrom !== undefined) {
        await escalateHeldCall(ctx, workspaceId, { sourceUrn: item.sourceUrn, team: early.escalatedFrom });
      }
      if (early.status !== undefined) {
        await settleHeldCall(ctx, workspaceId, { sourceUrn: item.sourceUrn, status: early.status });
      }
    }
    await askApprovers(ctx, workspaceId, taskId);
  }
  return { taskId, created: true };
}

async function earlyOutcome(
  ctx: MutationCtx,
  workspaceId: Id<"workspaces">,
  sourceUrn: string,
): Promise<Doc<"admetosHeldCallOutcomes"> | null> {
  return await ctx.db
    .query("admetosHeldCallOutcomes")
    .withIndex("by_workspace_source", (q) =>
      q.eq("workspaceId", workspaceId).eq("sourceUrn", sourceUrn),
    )
    .first();
}

/**
 * Govern settled a held call, or the gateway reported how its run ended.
 * The task that asked people about it (this workspace's task linked `from`
 * the call approval) records it, and stops asking:
 *
 * - denied or expired: the call will never run, so the task is closed as
 *   Govern, which publishes `task.completed` canceled and never
 *   `task.approved`, and the gate stops asking anyone.
 * - approved, or a run's outcome (which only follows an approval): the gate
 *   opens as Govern decided, counting no new votes, and the task completes.
 *
 * The recorded status only moves forward (mergeCallApproval), so executed
 * before decided ends where decided before executed does, and a redelivery
 * changes nothing. No matching task yet (the outcome overtook the request):
 * the outcome is kept, merged forward the same way, and the intake applies it
 * when the request arrives. A task a person already finished or closed keeps
 * its status; only the record is added. If the core refuses the move (a
 * blocker, an impact review), the record still stands and the gate still
 * stops asking.
 */
/** The task held for this call in the workspace, found by its `from` link. */
async function heldTask(ctx: MutationCtx, workspaceId: Id<"workspaces">, sourceUrn: string): Promise<Doc<"tasks"> | null> {
  const same = await ctx.db
    .query("tasks")
    .withIndex("by_source_urn", (q) => q.eq("sourceUrn", sourceUrn))
    .collect();
  for (const candidate of same) {
    const linked = (candidate.sourceLinks ?? []).some((l) => l.rel === "from" && l.urn === sourceUrn);
    if (linked && (await workspaceOfTask(ctx, candidate)) === workspaceId) return candidate;
  }
  return null;
}

/** The id of the task held for this call in the workspace, if there is one. */
export async function heldTaskId(ctx: MutationCtx, workspaceId: Id<"workspaces">, sourceUrn: string): Promise<Id<"tasks"> | null> {
  return (await heldTask(ctx, workspaceId, sourceUrn))?._id ?? null;
}

/**
 * Govern handed a held call's team obligation to the org's admins (ADR 0044
 * decision 3d): the task stops waiting on the team and waits on an owner or
 * admin. Approvals already given by someone who is not one are taken back,
 * as Govern no longer counts them; an admin's stays. Only a task still held
 * for that team moves, so a redelivery, or an escalation of a task already
 * decided, changes nothing. An escalation that overtook its request is kept
 * in admetosHeldCallOutcomes (pruned with inbound events) until it lands.
 */
export async function escalateHeldCall(
  ctx: MutationCtx,
  workspaceId: Id<"workspaces">,
  update: CallApprovalEscalation,
): Promise<"moved" | "kept" | "ignored"> {
  const task = await heldTask(ctx, workspaceId, update.sourceUrn);
  if (!task) {
    // The escalation overtook the request: keep it beside any early outcome,
    // and the intake applies it when the request lands.
    const early = await earlyOutcome(ctx, workspaceId, update.sourceUrn);
    if (!early) {
      await ctx.db.insert("admetosHeldCallOutcomes", {
        workspaceId,
        sourceUrn: update.sourceUrn,
        escalatedFrom: update.team,
        receivedAt: Date.now(),
      });
    } else if (early.escalatedFrom === undefined) {
      await ctx.db.patch(early._id, { escalatedFrom: update.team });
    }
    return "kept";
  }
  if (task.approverTeamId !== update.team || task.callApproval !== undefined || task.approvedAt !== undefined) return "ignored";
  const admins = (
    await ctx.db
      .query("memberships")
      .withIndex("by_workspace", (q) => q.eq("workspaceId", workspaceId))
      .collect()
  ).filter((m) => m.role === "owner" || m.role === "admin");
  const isAdmin = new Set(admins.map((m) => m.userClerkId));
  const kept = (task.approverIds ?? []).filter((id) => isAdmin.has(id));
  // The team was asked; those of them who are not admins can no longer answer, so their notice is withdrawn.
  await withdrawApprovalNotices(ctx, task, new Set(admins.map((m) => m.userClerkId)));
  await ctx.db.patch(task._id, {
    approverTeamId: undefined,
    approverRole: "admin",
    approverIds: kept.length ? kept : undefined,
    description: adminsDescription(task.approvalsRequired ?? 1, update.sourceUrn),
  });
  return "moved";
}

/** Where an approval notice for this task points: the one link askApprovers writes. */
function taskHref(task: Doc<"tasks">): string {
  return `/dashboard/l/${task.listId}/t/${task._id}`;
}

/**
 * Take back the approval notices for a task from everyone not in `keep`: they
 * were asked, and can no longer give the approval. Unread or read, the notice
 * goes, so nobody is left holding a request they cannot answer.
 */
async function withdrawApprovalNotices(ctx: MutationCtx, task: Doc<"tasks">, keep: Set<string>): Promise<number> {
  const href = taskHref(task);
  const asked = await ctx.db
    .query("notifications")
    .withIndex("by_href_type", (q) => q.eq("href", href).eq("type", "approval"))
    .collect();
  let removed = 0;
  for (const n of asked) {
    if (keep.has(n.userClerkId)) continue;
    await ctx.db.delete(n._id);
    removed++;
  }
  return removed;
}

/** At most this many people are asked about one held call. */
const MAX_ASKED = 50;

/**
 * Ask the people who may now decide a held call: an in-app notice and an
 * email, as request_approval asks a person. Held for a team, that is the
 * team's members; held for admins (escalated) or for no one in particular,
 * the workspace's owners and admins. Nothing is sent for a task that no
 * longer waits on anyone.
 */
export async function askApprovers(
  ctx: MutationCtx,
  workspaceId: Id<"workspaces">,
  taskId: Id<"tasks">,
): Promise<number> {
  const task = await ctx.db.get(taskId);
  if (!task || !awaitingApproval(task)) return 0;
  const members = await ctx.db
    .query("memberships")
    .withIndex("by_workspace", (q) => q.eq("workspaceId", workspaceId))
    .collect();
  const team = task.approverRole === "admin" ? undefined : task.approverTeamId;
  const asked = members.filter((m) =>
    team ? Boolean(m.admetosTeams?.includes(team)) : m.role === "owner" || m.role === "admin",
  );
  let sent = 0;
  for (const m of asked) {
    if (sent === MAX_ASKED) break;
    const user = await ctx.db
      .query("users")
      .withIndex("by_clerk_id", (q) => q.eq("clerkId", m.userClerkId))
      .unique();
    if (!user || user.erasedAt !== undefined) continue;
    await notify(ctx, {
      userClerkId: m.userClerkId,
      type: "approval",
      title: `${GOVERN_ACTOR.name} needs your approval`,
      body: task.title,
      href: taskHref(task),
    });
    if (user.email) {
      await ctx.scheduler.runAfter(0, internal.notifications.sendApprovalEmail, {
        toEmail: user.email,
        toName: user.name,
        agentName: GOVERN_ACTOR.name,
        taskTitle: task.title,
      });
    }
    sent++;
  }
  return sent;
}

export async function settleHeldCall(
  ctx: MutationCtx,
  workspaceId: Id<"workspaces">,
  update: { sourceUrn: string; status: CallApprovalStatus },
): Promise<void> {
  const task = await heldTask(ctx, workspaceId, update.sourceUrn);
  if (!task) {
    const early = await earlyOutcome(ctx, workspaceId, update.sourceUrn);
    if (!early) {
      await ctx.db.insert("admetosHeldCallOutcomes", {
        workspaceId,
        sourceUrn: update.sourceUrn,
        status: update.status,
        receivedAt: Date.now(),
      });
    } else if (mergeCallApproval(early.status, update.status) !== early.status) {
      await ctx.db.patch(early._id, { status: update.status });
    }
    return;
  }

  const status = mergeCallApproval(task.callApproval, update.status);
  const granted = callApprovalGranted(status);
  const patch: Partial<Doc<"tasks">> = {};
  if (status !== task.callApproval) patch.callApproval = status;
  // Govern counted the votes; the gate opens without one being cast here.
  if (granted && task.approvedAt === undefined) patch.approvedAt = Date.now();
  if (Object.keys(patch).length > 0) await ctx.db.patch(task._id, patch);

  const current = await ctx.db.get(task.statusId);
  if (current?.category === "complete" || current?.category === "closed") {
    return;
  }
  const category = granted ? "complete" : "closed";
  const target = (
    await ctx.db
      .query("listStatuses")
      .withIndex("by_list", (q) => q.eq("listId", task.listId))
      .collect()
  )
    .filter((st) => st.category === category)
    .sort((a, b) => a.position - b.position)[0];
  if (!target) return;
  try {
    await updateTaskCore(ctx, { taskId: task._id, statusId: target._id }, GOVERN_ACTOR);
  } catch (err) {
    // Refused before it wrote anything (every refusal in the core comes
    // before its patch), so the record above stands on its own.
    console.warn(
      `admetos: held call ${update.sourceUrn} is ${status}, task ${task._id} left open: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
}
