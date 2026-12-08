// The backend half of plan levels. Every rule is in src/lib/plan-level.ts;
// this file only answers the two questions the rules need from the database:
// what level is this node at, and does this person govern this scope.

import { ConvexError } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import type { MutationCtx, QueryCtx } from "./_generated/server";
import {
  above,
  canServe,
  checkHorizon,
  levelOf,
  normalizeLevel,
  type LevelActor,
  type PlanLevel,
} from "../src/lib/plan-level";

type Ctx = QueryCtx | MutationCtx;

type Actor = { type: "user" | "agent" | "system"; id: string };

/**
 * Whether a person governs a scope: they own the personal space, or they are
 * an owner or admin of the workspace. The same bar strategy is held to.
 */
export async function governsScope(
  ctx: Ctx,
  scopeType: "user" | "workspace",
  scopeId: string,
  subject: string,
): Promise<boolean> {
  if (scopeType === "user") return scopeId === subject;
  const membership = await ctx.db
    .query("memberships")
    .withIndex("by_user_and_workspace", (q) =>
      q.eq("userClerkId", subject).eq("workspaceId", scopeId as Id<"workspaces">),
    )
    .unique();
  return membership?.role === "owner" || membership?.role === "admin";
}

export async function levelActor(
  ctx: Ctx,
  node: Pick<Doc<"planNodes">, "scopeType" | "scopeId">,
  actor: Actor,
): Promise<LevelActor> {
  if (actor.type !== "user") return { type: actor.type };
  return {
    type: "user",
    governs: await governsScope(ctx, node.scopeType, node.scopeId, actor.id),
  };
}

/** The level a node is at: a question's own, or its question's for anything under it. */
export async function levelOfNode(ctx: Ctx, node: Doc<"planNodes">): Promise<PlanLevel> {
  let cur: Doc<"planNodes"> | null = node;
  // A node is at most two hops below its question (evidence, option, question).
  for (let i = 0; i < 3 && cur && cur.kind !== "question"; i++) {
    cur = cur.parentId ? await ctx.db.get(cur.parentId) : null;
  }
  return levelOf(cur?.level);
}

/**
 * Check that a question at `level` in `scopeId` may serve `servesId`: a live
 * decision, in the same scope, on a question exactly one level up.
 */
export async function checkServes(
  ctx: Ctx,
  scopeId: string,
  level: PlanLevel,
  servesId: Id<"planNodes">,
): Promise<void> {
  const up = above(level);
  if (!up) throw new ConvexError("A strategic question serves nothing above it.");
  const decision = await ctx.db.get(servesId);
  if (!decision || decision.kind !== "decision" || decision.scopeId !== scopeId) {
    throw new ConvexError("That decision is not in this workspace.");
  }
  if (decision.retractedAt !== undefined) {
    throw new ConvexError("That decision was retracted.");
  }
  const parentLevel = await levelOfNode(ctx, decision);
  if (!canServe(level, parentLevel)) {
    throw new ConvexError(`A ${level} question serves a ${up} decision.`);
  }
}

/**
 * Refuse a claim whose horizon does not fit its question's level. Only for a
 * question whose level was chosen: an unleveled question predates levels, and
 * refusing its claims now would change what an old plan allowed.
 */
export async function checkClaimHorizon(
  ctx: Ctx,
  decision: Doc<"planNodes">,
  dueAt: number,
): Promise<void> {
  const question = decision.parentId ? await ctx.db.get(decision.parentId) : null;
  const level = normalizeLevel(question?.level);
  if (!level) return;
  const check = checkHorizon(level, Date.now(), dueAt);
  if (!check.ok) throw new ConvexError(check.reason);
}
