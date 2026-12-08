import { describe, expect, it } from "vitest";
import { convexTest } from "convex-test";
import schema from "../convex/schema";
import { api } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { sha256Hex } from "../convex/_agentAuth";

// Plan levels, end to end. The rules are tested once in plan-level.test.ts;
// this file holds the server to them: who a decision lands for, what a
// question may serve, how far a claim may reach.

const modules = import.meta.glob("../convex/**/*.*s");

const ALICE = { subject: "user_alice" }; // owner
const BOB = { subject: "user_bob" }; // member
const KEY = "cua_test_level_agent";
const DAY = 86_400_000;
const OPEN_TASKS = { from: "tasks", filter: { status: "open" }, measure: "count" };

async function seed() {
  const t = convexTest(schema, modules);
  const workspaceId = await t.run(async (ctx) => {
    for (const [u, name] of [
      [ALICE, "Alice"],
      [BOB, "Bob"],
    ] as const) {
      await ctx.db.insert("users", {
        clerkId: u.subject,
        email: `${u.subject}@example.com`,
        name,
      });
    }
    const id = await ctx.db.insert("workspaces", {
      name: "Acme",
      slug: "acme",
      ownerClerkId: ALICE.subject,
      createdAt: Date.now(),
    });
    await ctx.db.insert("memberships", {
      userClerkId: ALICE.subject,
      workspaceId: id,
      role: "owner",
      joinedAt: Date.now(),
    });
    await ctx.db.insert("memberships", {
      userClerkId: BOB.subject,
      workspaceId: id,
      role: "member",
      joinedAt: Date.now(),
    });
    const agentId = await ctx.db.insert("agents", {
      name: "Ada",
      parentType: "workspace",
      parentId: id,
      createdByClerkId: ALICE.subject,
      createdAt: Date.now(),
      status: "active",
      role: "member",
      dailyActionLimit: 2000,
    });
    await ctx.db.insert("agentKeys", {
      agentId,
      keyHash: sha256Hex(KEY),
      keyPrefix: KEY.slice(0, 12),
      createdAt: Date.now(),
    });
    return id;
  });
  const alice = t.withIdentity(ALICE);
  const bob = t.withIdentity(BOB);
  const spaceId = await alice.mutation(api.spaces.create, {
    name: "HQ",
    parentType: "workspace",
    parentId: workspaceId,
  });
  const projectId = await alice.mutation(api.projects.create, { spaceId, name: "Launch" });
  return { t, alice, bob, workspaceId, spaceId, projectId };
}

type Setup = Awaited<ReturnType<typeof seed>>;

async function agentDecides(s: Setup, level?: "strategic" | "tactical" | "operational") {
  const { nodeId } = await s.t.mutation(api.agentApi.planAsk, {
    apiKey: KEY,
    projectId: s.projectId,
    body: `A ${level ?? "default"} question`,
    level,
  });
  return await s.t.mutation(api.agentApi.planDecide, {
    apiKey: KEY,
    questionId: nodeId,
    body: "Do it",
  });
}

describe("who a decision lands for", () => {
  it("an agent settles operational questions and proposes everything above", async () => {
    const s = await seed();
    expect((await agentDecides(s, "operational")).accepted).toBe(true);
    expect((await agentDecides(s, "tactical")).accepted).toBe(false);
    expect((await agentDecides(s, "strategic")).accepted).toBe(false);
    // Unset is operational: an agent still settles it, as it did before levels.
    expect((await agentDecides(s)).accepted).toBe(true);
  });

  it("a member proposes strategy; an owner accepts it", async () => {
    const s = await seed();
    const q = await s.bob.mutation(api.plans.ask, {
      projectId: s.projectId,
      body: "Which market first?",
      level: "strategic",
    });
    const { nodeId, accepted } = await s.bob.mutation(api.plans.decide, {
      questionId: q,
      body: "Europe",
    });
    expect(accepted).toBe(false);
    await expect(s.bob.mutation(api.plans.acceptDecision, { decisionId: nodeId })).rejects.toThrow(
      /owner or admin/,
    );
    await s.alice.mutation(api.plans.acceptDecision, { decisionId: nodeId });
    const row = await s.t.run((ctx) => ctx.db.get(nodeId));
    expect(row?.acceptedByName).toBe("Alice");
  });

  it("a member settles tactics and accepts an agent's tactical proposal", async () => {
    const s = await seed();
    const { nodeId, accepted } = await agentDecides(s, "tactical");
    expect(accepted).toBe(false);
    await s.bob.mutation(api.plans.acceptDecision, { decisionId: nodeId });
    const q = await s.bob.mutation(api.plans.ask, {
      projectId: s.projectId,
      body: "Two-week sprints?",
      level: "tactical",
    });
    expect((await s.bob.mutation(api.plans.decide, { questionId: q, body: "Yes" })).accepted).toBe(
      true,
    );
  });

  it("only an owner or admin reopens strategy", async () => {
    const s = await seed();
    const q = await s.alice.mutation(api.plans.ask, {
      projectId: s.projectId,
      body: "Which market first?",
      level: "strategic",
    });
    const { nodeId } = await s.alice.mutation(api.plans.decide, { questionId: q, body: "Europe" });
    await expect(s.bob.mutation(api.plans.retract, { nodeId })).rejects.toThrow(/owner or admin/);
    await s.alice.mutation(api.plans.retract, { nodeId });
  });
});

describe("the cascade", () => {
  async function strategicDecision(s: Setup) {
    const q = await s.alice.mutation(api.plans.ask, {
      projectId: s.projectId,
      body: "Which market first?",
      level: "strategic",
    });
    const { nodeId } = await s.alice.mutation(api.plans.decide, { questionId: q, body: "Europe" });
    return nodeId;
  }

  it("a tactical question serves a strategic decision, across projects", async () => {
    const s = await seed();
    const strategy = await strategicDecision(s);
    const other = await s.alice.mutation(api.projects.create, {
      spaceId: s.spaceId,
      name: "EU rollout",
    });
    const q = await s.bob.mutation(api.plans.ask, {
      projectId: other,
      body: "Which country first?",
      level: "tactical",
      servesId: strategy,
    });
    const rows = await s.bob.query(api.plans.forProject, { projectId: other });
    const row = rows.find((r) => r.id === q);
    expect(row?.level).toBe("tactical");
    expect(row?.servesBody).toBe("Europe");
  });

  it("refuses a question that skips a level or serves itself sideways", async () => {
    const s = await seed();
    const strategy = await strategicDecision(s);
    await expect(
      s.bob.mutation(api.plans.ask, {
        projectId: s.projectId,
        body: "Ship the banner?",
        level: "operational",
        servesId: strategy,
      }),
    ).rejects.toThrow(/serves a tactical decision/);
    await expect(
      s.alice.mutation(api.plans.ask, {
        projectId: s.projectId,
        body: "Another strategy",
        level: "strategic",
        servesId: strategy,
      }),
    ).rejects.toThrow(/nothing above/);
  });

  it("an agent finds the decisions it can serve, with their level", async () => {
    const s = await seed();
    const strategy = await strategicDecision(s);
    const found = await s.t.query(api.agentApi.findDecisions, { apiKey: KEY });
    expect(found[0]).toMatchObject({ decisionId: strategy, level: "strategic" });
    const { nodeId } = await s.t.mutation(api.agentApi.planAsk, {
      apiKey: KEY,
      projectId: s.projectId,
      body: "Which country first?",
      level: "tactical",
      servesId: strategy,
    });
    const plan = await s.t.query(api.agentApi.planRead, { apiKey: KEY, projectId: s.projectId });
    expect(plan.find((r) => r.id === nodeId)).toMatchObject({
      level: "tactical",
      servesId: strategy,
    });
  });
});

describe("how far a claim reaches", () => {
  async function decided(s: Setup, level?: "strategic" | "operational") {
    const q = await s.alice.mutation(api.plans.ask, { projectId: s.projectId, body: "Q", level });
    const { nodeId } = await s.alice.mutation(api.plans.decide, { questionId: q, body: "A" });
    return nodeId;
  }

  it("a strategic claim looks a quarter ahead, an operational one weeks", async () => {
    const s = await seed();
    const strategy = await decided(s, "strategic");
    await expect(
      s.alice.mutation(api.calibration.attach, {
        decisionId: strategy,
        query: OPEN_TASKS,
        direction: "down",
        dueAt: Date.now() + 14 * DAY,
      }),
    ).rejects.toThrow(/at least 90 days/);
    await s.alice.mutation(api.calibration.attach, {
      decisionId: strategy,
      query: OPEN_TASKS,
      direction: "down",
      dueAt: Date.now() + 90 * DAY,
    });
    const ops = await decided(s, "operational");
    await expect(
      s.alice.mutation(api.calibration.attach, {
        decisionId: ops,
        query: OPEN_TASKS,
        direction: "down",
        dueAt: Date.now() + 365 * DAY,
      }),
    ).rejects.toThrow(/within 30 days/);
  });

  it("leaves a question nobody leveled free of the ranges", async () => {
    const s = await seed();
    const old = await decided(s);
    await s.alice.mutation(api.calibration.attach, {
      decisionId: old,
      query: OPEN_TASKS,
      direction: "down",
      dueAt: Date.now() + 3_600_000,
    });
  });
});

describe("changing a level", () => {
  it("strategy is set by an owner or admin, and never under a decision", async () => {
    const s = await seed();
    const q = await s.bob.mutation(api.plans.ask, { projectId: s.projectId, body: "Q" });
    await expect(
      s.bob.mutation(api.plans.setLevel, { questionId: q, level: "strategic" }),
    ).rejects.toThrow(/owner or admin/);
    await s.bob.mutation(api.plans.setLevel, { questionId: q, level: "operational" });
    await s.alice.mutation(api.plans.setLevel, { questionId: q, level: "strategic" });
    await s.alice.mutation(api.plans.decide, { questionId: q, body: "A" });
    await expect(
      s.alice.mutation(api.plans.setLevel, { questionId: q, level: "tactical" }),
    ).rejects.toThrow(/Retract the decision/);
    const row = await s.t.run((ctx) => ctx.db.get(q as Id<"planNodes">));
    expect(row?.level).toBe("strategic");
  });
});
