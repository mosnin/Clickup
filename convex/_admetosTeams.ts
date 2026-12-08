import { ConvexError } from "convex/values";
import type { MutationCtx, QueryCtx } from "./_generated/server";
import type { Doc, Id } from "./_generated/dataModel";

// Admetos teams in Operate (Admetos ADR 0042, 0044). Accounts owns them; a
// membership mirrors the team ids of its person (memberships.admetosTeams,
// from a footing event or their token) and admetosTeams keeps the names. A
// task Govern holds for a team (tasks.approverTeamId) waits on a person in
// that team: anyone else's approval, or completion, is refused. Closing it
// stays open to everyone who could before, because a refusal never needs a
// quorum.

type Ctx = QueryCtx | MutationCtx;

/** The workspace a task lives in, or null for personal space and orphans. */
export async function workspaceOfTask(ctx: Ctx, task: Doc<"tasks">): Promise<Id<"workspaces"> | null> {
  const list = await ctx.db.get(task.listId);
  if (!list) return null;
  let spaceId: Id<"spaces"> | null = null;
  if (list.parentType === "space") spaceId = list.parentId as Id<"spaces">;
  else if (list.parentType === "project") {
    const project = await ctx.db.get(list.parentId as Id<"projects">);
    spaceId = project?.spaceId ?? null;
  } else if (list.parentType === "folder") {
    const folder = await ctx.db.get(list.parentId as Id<"folders">);
    spaceId = folder?.spaceId ?? null;
  }
  const space = spaceId ? await ctx.db.get(spaceId) : null;
  return space?.parentType === "workspace" ? (space.parentId as Id<"workspaces">) : null;
}

/** The name Accounts gave a team, or "the team" when Operate has not heard it (or it is gone). */
export async function teamName(ctx: Ctx, workspaceId: Id<"workspaces">, teamId: string): Promise<string> {
  const row = await ctx.db
    .query("admetosTeams")
    .withIndex("by_workspace_team", (q) => q.eq("workspaceId", workspaceId).eq("teamId", teamId))
    .first();
  return row && row.deletedAt === undefined && row.name ? row.name : "the team";
}

/** Whether a membership may approve the task: in its approving team, or an admin when it went to the admins. */
function mayApprove(task: Doc<"tasks">, membership: Doc<"memberships"> | null): boolean {
  if (task.approverRole === "admin") return membership !== null && (membership.role === "owner" || membership.role === "admin");
  if (!task.approverTeamId) return true;
  return Boolean(membership?.admetosTeams?.includes(task.approverTeamId));
}

/** Whether `subject` may approve the task: true for a task held for no one in particular. */
export async function inApprovingTeam(ctx: Ctx, task: Doc<"tasks">, subject: string): Promise<boolean> {
  if (!task.approverTeamId && !task.approverRole) return true;
  const workspaceId = await workspaceOfTask(ctx, task);
  if (!workspaceId) return false;
  const membership = await ctx.db
    .query("memberships")
    .withIndex("by_user_and_workspace", (q) => q.eq("userClerkId", subject).eq("workspaceId", workspaceId))
    .first();
  return mayApprove(task, membership);
}

/** Refuse `subject` approving (or completing) a task held for a team they are not in, or for admins when they are not one. */
export async function requireApprovingTeam(ctx: MutationCtx, task: Doc<"tasks">, subject: string): Promise<void> {
  if (await inApprovingTeam(ctx, task, subject)) return;
  if (task.approverRole === "admin") throw new ConvexError("Only admins can approve this.");
  const workspaceId = await workspaceOfTask(ctx, task);
  const name = workspaceId ? await teamName(ctx, workspaceId, task.approverTeamId!) : "the team";
  throw new ConvexError(`Only people in ${name} can approve this.`);
}

/**
 * A person's footing changed (their teams, or they left the workspace): their
 * approvals on tasks still waiting count as they stand now (ADR 0044). An
 * approval from someone no longer a member, or no longer in the task's
 * approving team, is taken back. Taking one back never opens a gate, so this
 * only ever removes; Govern recounts its own copy of the same votes.
 * Returns how many tasks changed.
 */
export async function recountApprovals(ctx: MutationCtx, workspaceId: Id<"workspaces">, subject: string): Promise<number> {
  const membership = await ctx.db
    .query("memberships")
    .withIndex("by_user_and_workspace", (q) => q.eq("userClerkId", subject).eq("workspaceId", workspaceId))
    .first();
  const gated = await ctx.db
    .query("tasks")
    .withIndex("by_approval", (q) => q.eq("requiresApproval", true))
    .collect();
  let changed = 0;
  for (const task of gated) {
    if (task.approvedAt !== undefined || task.callApproval !== undefined) continue;
    if (!task.approverIds?.includes(subject)) continue;
    const counts = membership !== null && mayApprove(task, membership);
    if (counts) continue;
    if ((await workspaceOfTask(ctx, task)) !== workspaceId) continue;
    const rest = task.approverIds.filter((id) => id !== subject);
    await ctx.db.patch(task._id, { approverIds: rest.length ? rest : undefined });
    changed += 1;
  }
  return changed;
}
