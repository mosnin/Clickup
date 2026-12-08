import { ConvexError, v } from "convex/values";
import { mutation, query } from "./_generated/server";
import type { MutationCtx, QueryCtx } from "./_generated/server";
import type { Doc, Id } from "./_generated/dataModel";
import { requireListAccess } from "./_authz";
import { scopeForList } from "./events";
import { checkParentAccess, withDerivedProgress } from "./goals";
import { milestonesWithProgress } from "./milestones";
import { progressForProject } from "./roadmaps";
import {
  canServe,
  levelOfKind,
  rollupServing,
  type ServingKind,
  type ServingTarget,
} from "../src/lib/plan-level";

// The cascade between a strategic goal and the tactical targets that serve
// it: milestones, sprints and roadmap phases, each carrying `goalId`. A link
// is a property of the target, not a new place: the target stays where it
// lives and the goal reads it live (`servedBy`).
//
// A target may serve a goal only in the goal's own scope. A personal goal is
// served by milestones in the same person's personal space; a workspace goal
// by that workspace's milestones, sprints and roadmap phases. Anything else
// would let a goal report on work its readers cannot see.

const KIND = v.union(
  v.literal("milestone"),
  v.literal("sprint"),
  v.literal("roadmap_phase"),
);

function assertLevels(kind: ServingKind) {
  const child = levelOfKind(kind);
  const parent = levelOfKind("goal");
  if (!child || !parent || !canServe(child, parent)) {
    throw new ConvexError("That cannot serve a goal");
  }
}

function inGoalScope(goal: Doc<"goals">, scope: { scopeType: string; scopeId: string } | null) {
  return !!scope && scope.scopeType === goal.parentType && scope.scopeId === goal.parentId;
}

export const link = mutation({
  args: {
    goalId: v.id("goals"),
    kind: KIND,
    targetId: v.string(),
    phaseId: v.optional(v.string()),
    // false unlinks. Unlinking a target from a goal it does not serve is a no-op.
    linked: v.boolean(),
  },
  handler: async (ctx, { goalId, kind, targetId, phaseId, linked }) => {
    const goal = await ctx.db.get(goalId);
    if (!goal) throw new ConvexError("Goal not found");
    await checkParentAccess(ctx, goal.parentType, goal.parentId);
    assertLevels(kind);
    const value = linked ? goalId : undefined;

    if (kind === "milestone") {
      const id = ctx.db.normalizeId("milestones", targetId);
      const m = id ? await ctx.db.get(id) : null;
      if (!m) throw new ConvexError("Milestone not found");
      const { list } = await requireListAccess(ctx, m.listId);
      if (!inGoalScope(goal, await scopeForList(ctx, list))) {
        throw new ConvexError("That milestone is outside this goal's scope");
      }
      if (!linked && m.goalId !== goalId) return;
      await ctx.db.patch(m._id, { goalId: value });
      return;
    }

    if (goal.parentType !== "workspace") {
      throw new ConvexError("Only a workspace goal can be served by a sprint or a roadmap");
    }

    if (kind === "sprint") {
      const id = ctx.db.normalizeId("sprints", targetId);
      const s = id ? await ctx.db.get(id) : null;
      if (!s) throw new ConvexError("Sprint not found");
      if (s.workspaceId !== goal.parentId) {
        throw new ConvexError("That sprint is outside this goal's scope");
      }
      if (!linked && s.goalId !== goalId) return;
      await ctx.db.patch(s._id, { goalId: value });
      return;
    }

    const id = ctx.db.normalizeId("roadmaps", targetId);
    const r = id ? await ctx.db.get(id) : null;
    if (!r) throw new ConvexError("Roadmap not found");
    if (r.workspaceId !== goal.parentId) {
      throw new ConvexError("That roadmap is outside this goal's scope");
    }
    if (!phaseId || !r.phases.some((p) => p.id === phaseId)) {
      throw new ConvexError("Phase not found");
    }
    await ctx.db.patch(r._id, {
      phases: r.phases.map((p) =>
        p.id !== phaseId
          ? p
          : linked
            ? { ...p, goalId }
            : p.goalId === goalId
              ? { id: p.id, name: p.name, targetDate: p.targetDate }
              : p,
      ),
    });
  },
});

export type ServedTarget = ServingTarget & {
  id: string;
  phaseId?: string;
  name: string;
};

async function targetsFor(
  ctx: QueryCtx | MutationCtx,
  goal: Doc<"goals">,
): Promise<ServedTarget[]> {
  const out: ServedTarget[] = [];

  // Milestones: only those whose list the reader can open, and still in scope
  // (a list moved to another space since it was linked stops counting).
  const milestones = await ctx.db
    .query("milestones")
    .withIndex("by_goal", (q) => q.eq("goalId", goal._id))
    .collect();
  const byList = new Map<Id<"lists">, Doc<"milestones">[]>();
  for (const m of milestones) byList.set(m.listId, [...(byList.get(m.listId) ?? []), m]);
  for (const [listId, ms] of byList) {
    let list: Doc<"lists">;
    try {
      ({ list } = await requireListAccess(ctx, listId));
    } catch {
      continue;
    }
    if (!inGoalScope(goal, await scopeForList(ctx, list))) continue;
    const ids = new Set(ms.map((m) => m._id));
    for (const m of await milestonesWithProgress(ctx, listId)) {
      if (!ids.has(m._id)) continue;
      out.push({
        kind: "milestone",
        id: m._id,
        name: m.name,
        done: m.status === "complete",
        due: m.targetDate,
      });
    }
  }

  if (goal.parentType !== "workspace") return out;
  const workspaceId = goal.parentId as Id<"workspaces">;

  const sprints = await ctx.db
    .query("sprints")
    .withIndex("by_goal", (q) => q.eq("goalId", goal._id))
    .collect();
  for (const s of sprints) {
    if (s.workspaceId !== workspaceId) continue;
    out.push({ kind: "sprint", id: s._id, name: s.name, done: s.status === "complete", due: s.endDate });
  }

  const roadmaps = await ctx.db
    .query("roadmaps")
    .withIndex("by_workspace", (q) => q.eq("workspaceId", workspaceId))
    .collect();
  for (const r of roadmaps) {
    const serving = r.phases.filter((p) => p.goalId === goal._id);
    if (serving.length === 0) continue;
    const assigned = await ctx.db
      .query("projects")
      .withIndex("by_roadmap", (q) => q.eq("roadmapId", r._id))
      .collect();
    for (const p of serving) {
      // A phase is done when every live project in it is: something to have
      // finished, and nothing left open.
      let projects = 0;
      let finished = 0;
      for (const project of assigned) {
        if (project.archivedAt !== undefined || project.roadmapPhaseId !== p.id) continue;
        projects += 1;
        const progress = await progressForProject(ctx, project._id);
        if (progress.total > 0 && progress.done === progress.total) finished += 1;
      }
      out.push({
        kind: "roadmap_phase",
        id: r._id,
        phaseId: p.id,
        name: `${r.name}: ${p.name}`,
        done: projects > 0 && finished === projects,
        due: p.targetDate,
      });
    }
  }
  return out;
}

/** The tactical targets serving a goal, and how far along they are. */
export const servedBy = query({
  args: { goalId: v.id("goals") },
  handler: async (ctx, { goalId }) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) return null;
    const goal = await ctx.db.get(goalId);
    if (!goal) return null;
    try {
      await checkParentAccess(ctx, goal.parentType, goal.parentId);
    } catch {
      return null;
    }
    const targets = await targetsFor(ctx, goal);
    const derived = await withDerivedProgress(ctx, goal);
    return {
      goal: { _id: goal._id, title: goal.title, status: derived.status },
      targets,
      rollup: rollupServing(targets, Date.now()),
    };
  },
});

/** Called when a goal is deleted: every target that served it lets go. */
export async function clearGoalLinks(ctx: MutationCtx, goal: Doc<"goals">) {
  for (const m of await ctx.db
    .query("milestones")
    .withIndex("by_goal", (q) => q.eq("goalId", goal._id))
    .collect()) {
    await ctx.db.patch(m._id, { goalId: undefined });
  }
  if (goal.parentType !== "workspace") return;
  for (const s of await ctx.db
    .query("sprints")
    .withIndex("by_goal", (q) => q.eq("goalId", goal._id))
    .collect()) {
    await ctx.db.patch(s._id, { goalId: undefined });
  }
  for (const r of await ctx.db
    .query("roadmaps")
    .withIndex("by_workspace", (q) => q.eq("workspaceId", goal.parentId as Id<"workspaces">))
    .collect()) {
    if (!r.phases.some((p) => p.goalId === goal._id)) continue;
    await ctx.db.patch(r._id, {
      phases: r.phases.map((p) =>
        p.goalId === goal._id ? { id: p.id, name: p.name, targetDate: p.targetDate } : p,
      ),
    });
  }
}
