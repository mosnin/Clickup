import { v } from "convex/values";
import { query } from "./_generated/server";
import type { Doc, Id } from "./_generated/dataModel";
import type { QueryCtx } from "./_generated/server";
import { canAccessSpace, getSpaceForList } from "./_authz";
import { getRollup } from "./rollups";
import { listUserSpaces } from "./_userSpaces";

async function canSeeList(
  ctx: QueryCtx,
  listId: Id<"lists">,
  subject: string,
): Promise<boolean> {
  const list = await ctx.db.get(listId);
  if (!list) return false;
  const space = await getSpaceForList(ctx, list);
  if (!space) return false;
  return await canAccessSpace(ctx, space, { subject });
}

// The Home page's single live subscription: where every project stands
// right now, plus the numbers that matter today. Convex queries are
// reactive, so every tile on Home moves the moment the data does — a task
// completes, an agent heartbeats, a comment lands.
//
// Walks the user's accessible lists (same O(tasks-in-scope) shape as
// reports.workspaceSummary / myWork); fine at target scale.

type ProjectCard = {
  listId: Id<"lists">;
  name: string;
  place: string; // "Personal · HQ" or "Acme · Growth"
  description?: string;
  projectStatus?: Doc<"lists">["projectStatus"];
  targetDate?: number;
  total: number;
  done: number;
  inProgress: number;
  overdue: number;
  dueSoon: number; // next 7 days
  /** ms of the newest event touching this list, for recency sort. */
  lastActivityAt: number;
};

async function listsForSpace(
  ctx: QueryCtx,
  spaceId: Id<"spaces">,
): Promise<Doc<"lists">[]> {
  const direct = await ctx.db
    .query("lists")
    .withIndex("by_parent", (q) =>
      q.eq("parentType", "space").eq("parentId", spaceId),
    )
    .collect();
  const projects = await ctx.db
    .query("projects")
    .withIndex("by_space", (q) => q.eq("spaceId", spaceId))
    .collect();
  const nested = await Promise.all(
    projects.map((f) =>
      ctx.db
        .query("lists")
        .withIndex("by_parent", (q) =>
          q.eq("parentType", "project").eq("parentId", f._id),
        )
        .collect(),
    ),
  );
  return [...direct, ...nested.flat()];
}

export const get = query({
  // Due dates are stored as LOCAL-midnight timestamps (lib/dates), so day
  // bucketing needs the caller's local start-of-day — the server only knows
  // UTC. Optional for older callers; falls back to the UTC day boundary.
  args: { todayStart: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) return null;
    const subject = identity.subject;
    const now = Date.now();
    const DAY_MS = 24 * 60 * 60 * 1000;
    const todayStart =
      args.todayStart !== undefined &&
      Math.abs(args.todayStart - now) < 2 * DAY_MS
        ? args.todayStart
        : Math.floor(now / DAY_MS) * DAY_MS;
    const todayEndTs = todayStart + DAY_MS;
    const weekAhead = now + 7 * DAY_MS;

    // ── Scope: personal space + member workspaces ──
    const scopes: {
      space: Doc<"spaces">;
      place: string;
      scopeType: "user" | "workspace";
      scopeId: string;
    }[] = [];
    // Collect every user-scoped space. .unique() throws once someone
    // creates a second one (company spaces under the same Clerk subject);
    // .first() would hide the rest from Home.
    for (const space of await listUserSpaces(ctx, subject)) {
      scopes.push({
        space,
        place: "Personal",
        scopeType: "user",
        scopeId: subject,
      });
    }
    const memberships = await ctx.db
      .query("memberships")
      .withIndex("by_user", (q) => q.eq("userClerkId", subject))
      .collect();
    for (const m of memberships) {
      const ws = await ctx.db.get(m.workspaceId);
      if (!ws) continue;
      const wsSpaces = await ctx.db
        .query("spaces")
        .withIndex("by_parent", (q) =>
          q.eq("parentType", "workspace").eq("parentId", m.workspaceId),
        )
        .collect();
      for (const sp of wsSpaces) {
        // Archived spaces disappear from Home tiles (they already leave the
        // sidebar — see sidebar.ts) but keep their underlying data.
        // Private spaces the caller can't enter must not contribute
        // cards, counts, or ticker titles — same gate as reports/search.
        if (sp.archivedAt) continue;
        if (!(await canAccessSpace(ctx, sp, { subject }))) continue;
        scopes.push({
          space: sp,
          place: ws.name,
          scopeType: "workspace",
          scopeId: m.workspaceId,
        });
      }
    }

    // ── Recent events per scope: recency + the live ticker ──
    const scopeKeys = new Set<string>();
    const ticker: {
      id: string;
      type: string;
      entityTitle?: string;
      actorName: string;
      actorType: string;
      listId?: Id<"lists">;
      createdAt: number;
    }[] = [];
    const lastEventByList = new Map<string, number>();
    // 7 buckets, index 0 = six days ago … 6 = today (caller's local days).
    const completions7d = [0, 0, 0, 0, 0, 0, 0];
    for (const sc of scopes) {
      const key = `${sc.scopeType}:${sc.scopeId}`;
      if (scopeKeys.has(key)) continue;
      scopeKeys.add(key);
      // 200/scope (was 25): the ticker only shows the newest 10, but the
      // completions chart needs a real 7-day window — at 25, busy scopes
      // pushed completions out and the chart undercounted.
      const events = await ctx.db
        .query("events")
        .withIndex("by_scope", (q) =>
          q.eq("scopeType", sc.scopeType).eq("scopeId", sc.scopeId),
        )
        .order("desc")
        .take(200);
      for (const e of events) {
        // Workspace-scoped events include private-space work. Drop any
        // row whose list the caller cannot open so Home never titles a
        // secret task or counts its completion.
        if (e.listId && !(await canSeeList(ctx, e.listId, subject))) {
          continue;
        }
        if (e.type === "task.completed" && e.createdAt >= todayStart - 6 * DAY_MS) {
          const bucket = Math.floor((e.createdAt - (todayStart - 6 * DAY_MS)) / DAY_MS);
          if (bucket >= 0 && bucket <= 6) completions7d[bucket] += 1;
        }
        if (e.listId) {
          const cur = lastEventByList.get(e.listId) ?? 0;
          if (e.createdAt > cur) lastEventByList.set(e.listId, e.createdAt);
        }
        ticker.push({
          id: e._id,
          type: e.type,
          entityTitle: e.entityTitle,
          actorName: e.actorName,
          actorType: e.actorType,
          listId: e.listId,
          createdAt: e.createdAt,
        });
      }
    }
    ticker.sort((a, b) => b.createdAt - a.createdAt);

    // ── Per-project rollups ──
    const projects: ProjectCard[] = [];
    let myOpen = 0;
    let myOverdue = 0;
    let myDueToday = 0;

    for (const sc of scopes) {
      const lists = await listsForSpace(ctx, sc.space._id);
      for (const list of lists) {
        const rollup = await getRollup(ctx, list._id);

        let total: number;
        let done: number;
        let inProgress: number;
        let overdue = 0;
        let dueSoon = 0;

        // Total/done/inProgress come from the maintained rollup. Overdue,
        // due-soon, and "my" numbers need per-task due dates/assignees, so
        // they still require a scan — but only of lists that actually have
        // open tasks. A list the rollup shows as fully done/closed can't
        // contribute anything overdue/due-soon/mine, so we skip the query
        // entirely; that's the real reduction from the old O(all tasks)
        // shape (most workspaces accumulate far more done lists than open
        // ones over time).
        const needsScan = !rollup || rollup.total - rollup.done > 0;
        if (needsScan) {
          const statuses = await ctx.db
            .query("listStatuses")
            .withIndex("by_list", (q) => q.eq("listId", list._id))
            .collect();
          const doneIds = new Set(
            statuses
              .filter(
                (s) => s.category === "complete" || s.category === "closed",
              )
              .map((s) => s._id),
          );
          const inProgressIds = new Set(
            statuses
              .filter((s) => s.category === "in_progress")
              .map((s) => s._id),
          );
          const tasks = await ctx.db
            .query("tasks")
            .withIndex("by_list", (q) => q.eq("listId", list._id))
            .collect();

          let scannedDone = 0;
          let scannedInProgress = 0;
          for (const t of tasks) {
            const isDone = doneIds.has(t.statusId);
            if (isDone) scannedDone += 1;
            else if (inProgressIds.has(t.statusId)) scannedInProgress += 1;
            // Due dates are local-midnight stamps: "overdue" means the due
            // DAY has fully passed (dueDate < todayStart), and "due today"
            // is [todayStart, todayEnd). Comparing against the instant
            // `now` wrongly counted every due-today task as overdue.
            if (!isDone && t.dueDate) {
              if (t.dueDate < todayStart) overdue += 1;
              else if (t.dueDate < weekAhead) dueSoon += 1;
            }
            if (!isDone && (t.assigneeClerkIds ?? []).includes(subject)) {
              myOpen += 1;
              if (t.dueDate) {
                if (t.dueDate < todayStart) myOverdue += 1;
                else if (t.dueDate < todayEndTs) myDueToday += 1;
              }
            }
          }
          // Queries can't write, so a missing rollup row is only ever
          // filled in by tasks.ts on the next write or by the
          // rollups.backfillAll one-shot — fall back to the scan's own
          // counts rather than trying to persist anything here.
          total = rollup ? rollup.total : tasks.length;
          done = rollup ? rollup.done : scannedDone;
          inProgress = rollup ? rollup.inProgress : scannedInProgress;
        } else {
          total = rollup.total;
          done = rollup.done;
          inProgress = rollup.inProgress;
        }

        projects.push({
          listId: list._id,
          name: list.name,
          place: `${sc.place} · ${sc.space.name}`,
          description: list.description,
          projectStatus: list.projectStatus,
          targetDate: list.targetDate,
          total,
          done,
          inProgress,
          overdue,
          dueSoon,
          lastActivityAt: lastEventByList.get(list._id) ?? list.createdAt,
        });
      }
    }
    projects.sort((a, b) => b.lastActivityAt - a.lastActivityAt);

    // ── Agents: who's online / working right now ──
    const agentsWorking: {
      agentId: Id<"agents">;
      admetosAgentId?: string;
      name: string;
      statusText?: string;
      online: boolean;
      working: boolean;
    }[] = [];
    const seenScopes = new Set<string>();
    for (const sc of scopes) {
      const key = `${sc.scopeType}:${sc.scopeId}`;
      if (seenScopes.has(key)) continue;
      seenScopes.add(key);
      const agents = await ctx.db
        .query("agents")
        .withIndex("by_parent", (q) =>
          q
            .eq("parentType", sc.scopeType)
            .eq("parentId", sc.scopeId),
        )
        .collect();
      for (const a of agents) {
        if (a.status !== "active") continue;
        const latestPresenceAt = Math.max(
          a.lastConnectedAt ?? 0,
          a.lastHeartbeatAt ?? 0,
          a.lastConnectedAt === undefined &&
          a.lastHeartbeatAt === undefined
            ? (a.lastSeenAt ?? 0)
            : 0,
        );
        const online =
          latestPresenceAt > 0 && now - latestPresenceAt < 5 * 60 * 1000;
        agentsWorking.push({
          agentId: a._id,
          admetosAgentId: a.admetosAgentId,
          name: a.name,
          statusText: a.statusText,
          online,
          working: online && a.currentTaskId !== undefined,
        });
      }
    }
    const onlineAgents = agentsWorking.filter((agent) => agent.online);

    return {
      projects: projects.slice(0, 12),
      totalProjects: projects.length,
      me: { open: myOpen, overdue: myOverdue, dueToday: myDueToday },
      // The "Agents online" card must never turn an old status message into
      // apparent live presence. Keep offline agents out of its preview.
      agents: onlineAgents.slice(0, 8),
      // Full-fleet online count — the preview above is capped at 8.
      totalAgentsOnline: onlineAgents.length,
      ticker: ticker.slice(0, 10),
      completions7d,
    };
  },
});
