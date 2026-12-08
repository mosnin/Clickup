import { describe, expect, it } from "vitest";
import { convexTest } from "convex-test";
import schema from "../convex/schema";
import { api } from "../convex/_generated/api";
import { describeServing, rollupServing } from "../src/lib/plan-level";

// The cascade from a strategic goal down to the tactical targets serving it:
// milestones, sprints and roadmap phases carry `goalId`, and the goal reads
// them live. Covers the rollup, the scope fence (a target from another
// workspace, or a sprint under a personal goal, is refused), unlinking, and
// the goal's deletion letting go of every link while the targets survive.

const modules = import.meta.glob("../convex/**/*.*s");
const ALICE = { subject: "user_alice", email: "alice@example.com" };
const MALLORY = { subject: "user_mallory", email: "mallory@example.com" };
const DAY = 86_400_000;

async function setup() {
  const t = convexTest(schema, modules);
  const now = Date.now();
  const ids = await t.run(async (ctx) => {
    for (const u of [ALICE, MALLORY]) {
      await ctx.db.insert("users", { clerkId: u.subject, email: u.email, name: u.subject });
    }
    async function workspace(owner: string, name: string) {
      const workspaceId = await ctx.db.insert("workspaces", {
        name,
        slug: name.toLowerCase(),
        ownerClerkId: owner,
        createdAt: now,
      });
      await ctx.db.insert("memberships", { userClerkId: owner, workspaceId, role: "owner", joinedAt: now });
      const spaceId = await ctx.db.insert("spaces", {
        name: `${name} HQ`,
        parentType: "workspace",
        parentId: workspaceId,
        position: 0,
        createdAt: now,
      });
      const listId = await ctx.db.insert("lists", {
        name: `${name} launch`,
        parentType: "space",
        parentId: spaceId,
        position: 0,
        createdAt: now,
      });
      return { workspaceId, listId };
    }
    const acme = await workspace(ALICE.subject, "Acme");
    const rival = await workspace(MALLORY.subject, "Rival");

    const goal = (parentType: "user" | "workspace", parentId: string, title: string) =>
      ctx.db.insert("goals", {
        parentType,
        parentId,
        title,
        targetType: "boolean",
        targetValue: 1,
        currentValue: 0,
        status: "open",
        ownerClerkId: ALICE.subject,
        createdAt: now,
      });
    const milestone = (listId: typeof acme.listId, name: string, done: boolean, due: number) =>
      ctx.db.insert("milestones", {
        listId,
        name,
        targetDate: due,
        position: 0,
        status: done ? "complete" : "open",
        createdByActorId: ALICE.subject,
        createdAt: now,
      });

    return {
      acme,
      rival,
      goalId: await goal("workspace", acme.workspaceId, "Win the mid-market"),
      personalGoalId: await goal("user", ALICE.subject, "Ship the side project"),
      beta: await milestone(acme.listId, "Beta cut", true, now - 3 * DAY),
      freeze: await milestone(acme.listId, "Design freeze", false, now - DAY),
      foreign: await milestone(rival.listId, "Their beta", false, now + DAY),
      sprintId: await ctx.db.insert("sprints", {
        workspaceId: acme.workspaceId,
        name: "Sprint 12",
        startDate: now - DAY,
        endDate: now + 10 * DAY,
        status: "active",
        createdByActorId: ALICE.subject,
        createdAt: now,
      }),
      roadmapId: await ctx.db.insert("roadmaps", {
        workspaceId: acme.workspaceId,
        name: "2027",
        phases: [
          { id: "ph_now", name: "Now", targetDate: now + 30 * DAY },
          { id: "ph_next", name: "Next" },
        ],
        position: 0,
        createdAt: now,
      }),
    };
  });
  return { t, ids, alice: t.withIdentity(ALICE) };
}

describe("rollupServing", () => {
  it("counts done and late, and never calls a finished target late", () => {
    const now = 1000;
    const r = rollupServing(
      [
        { kind: "milestone", done: true, due: 10 },
        { kind: "milestone", done: false, due: 10 },
        { kind: "sprint", done: false, due: 5000 },
        { kind: "roadmap_phase", done: false },
      ],
      now,
    );
    expect(r).toEqual({ total: 4, done: 1, late: 1 });
    expect(describeServing(r)).toBe("1 of 4 targets done, 1 late");
    expect(describeServing({ total: 2, done: 2, late: 0 })).toBe("2 of 2 targets done");
    expect(describeServing({ total: 0, done: 0, late: 0 })).toBeNull();
  });
});

describe("goal links", () => {
  it("rolls a goal up from the milestones, sprint and phase that serve it", async () => {
    const { ids, alice } = await setup();
    const { goalId } = ids;
    await alice.mutation(api.goalLinks.link, { goalId, kind: "milestone", targetId: ids.beta, linked: true });
    await alice.mutation(api.goalLinks.link, { goalId, kind: "milestone", targetId: ids.freeze, linked: true });
    await alice.mutation(api.goalLinks.link, { goalId, kind: "sprint", targetId: ids.sprintId, linked: true });
    await alice.mutation(api.goalLinks.link, {
      goalId,
      kind: "roadmap_phase",
      targetId: ids.roadmapId,
      phaseId: "ph_now",
      linked: true,
    });

    const served = await alice.query(api.goalLinks.servedBy, { goalId });
    expect(served!.targets.map((x) => x.name).sort()).toEqual(
      ["2027: Now", "Beta cut", "Design freeze", "Sprint 12"].sort(),
    );
    expect(served!.rollup).toEqual({ total: 4, done: 1, late: 1 });

    // Unlinking takes one out; the milestone itself is untouched.
    await alice.mutation(api.goalLinks.link, { goalId, kind: "milestone", targetId: ids.freeze, linked: false });
    const after = await alice.query(api.goalLinks.servedBy, { goalId });
    expect(after!.rollup).toEqual({ total: 3, done: 1, late: 0 });
  });

  it("refuses a target outside the goal's scope", async () => {
    const { t, ids, alice } = await setup();
    // Alice is not in Rival, so she cannot even open its milestone's list.
    await expect(
      alice.mutation(api.goalLinks.link, { goalId: ids.goalId, kind: "milestone", targetId: ids.foreign, linked: true }),
    ).rejects.toThrow();
    // A personal goal cannot be served by a workspace's milestone or sprint.
    await expect(
      alice.mutation(api.goalLinks.link, { goalId: ids.personalGoalId, kind: "milestone", targetId: ids.beta, linked: true }),
    ).rejects.toThrow(/scope/);
    await expect(
      alice.mutation(api.goalLinks.link, { goalId: ids.personalGoalId, kind: "sprint", targetId: ids.sprintId, linked: true }),
    ).rejects.toThrow(/workspace goal/);
    // And nobody outside the goal's scope can link to it at all.
    const mallory = t.withIdentity(MALLORY);
    await expect(
      mallory.mutation(api.goalLinks.link, { goalId: ids.goalId, kind: "sprint", targetId: ids.sprintId, linked: true }),
    ).rejects.toThrow(/Forbidden/);
  });

  it("deleting the goal clears every link and keeps every target", async () => {
    const { t, ids, alice } = await setup();
    const { goalId } = ids;
    await alice.mutation(api.goalLinks.link, { goalId, kind: "milestone", targetId: ids.beta, linked: true });
    await alice.mutation(api.goalLinks.link, { goalId, kind: "sprint", targetId: ids.sprintId, linked: true });
    await alice.mutation(api.goalLinks.link, {
      goalId,
      kind: "roadmap_phase",
      targetId: ids.roadmapId,
      phaseId: "ph_next",
      linked: true,
    });
    await alice.mutation(api.goals.remove, { goalId });
    await t.run(async (ctx) => {
      expect((await ctx.db.get(ids.beta))!.goalId).toBeUndefined();
      expect((await ctx.db.get(ids.sprintId))!.goalId).toBeUndefined();
      const r = (await ctx.db.get(ids.roadmapId))!;
      expect(r.phases.every((p) => p.goalId === undefined)).toBe(true);
      expect(r.phases.map((p) => p.name)).toEqual(["Now", "Next"]);
    });
  });
});
