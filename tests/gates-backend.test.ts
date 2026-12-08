import { describe, expect, it } from "vitest";
import { convexTest } from "convex-test";
import schema from "../convex/schema";
import { api } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { sha256Hex } from "../convex/_agentAuth";

// Gates on a column, end to end. The promises held here are the ones that
// make a gate worth having: an agent can put evidence forward and nothing
// else; a refusal writes nothing; a waiver is recorded beside the criteria
// and never changes them; and nothing (an automation, a create) slips a task
// past a gate by another door.

const modules = import.meta.glob("../convex/**/*.*s");
const ALICE = { subject: "user_alice" };
const BOB = { subject: "user_bob" };

const DOD = {
  title: "Definition of Done",
  criteria: [
    { id: "review", kind: "approvals", min: 1, excludeAuthor: true, label: "Review" },
    { id: "demo", kind: "evidence", accepts: ["demo"], label: "Demo" },
  ],
};

async function setup() {
  const t = convexTest(schema, modules);
  const ids = await t.run(async (ctx) => {
    const now = Date.now();
    const workspaceId = await ctx.db.insert("workspaces", {
      name: "Team",
      slug: "team",
      ownerClerkId: ALICE.subject,
      createdAt: now,
    });
    for (const who of [ALICE.subject, BOB.subject]) {
      await ctx.db.insert("memberships", {
        workspaceId,
        userClerkId: who,
        role: who === ALICE.subject ? "owner" : "member",
        joinedAt: now,
      });
    }
    const spaceId = await ctx.db.insert("spaces", {
      name: "HQ",
      parentType: "workspace",
      parentId: workspaceId,
      position: 0,
      createdAt: now,
    });
    const listId = await ctx.db.insert("lists", {
      name: "Build",
      parentType: "space",
      parentId: spaceId,
      position: 0,
      createdAt: now,
    });
    const todo = await ctx.db.insert("listStatuses", {
      listId, name: "To Do", color: "#aaa", category: "open", position: 0, createdAt: now,
    });
    const review = await ctx.db.insert("listStatuses", {
      listId, name: "Review", color: "#aaa", category: "in_progress", position: 1, createdAt: now,
    });
    const done = await ctx.db.insert("listStatuses", {
      listId, name: "Done", color: "#0f0", category: "complete", position: 2, createdAt: now,
    });
    const agentId = await ctx.db.insert("agents", {
      name: "Scout",
      parentType: "workspace",
      parentId: workspaceId,
      status: "active",
      createdByClerkId: ALICE.subject,
      createdAt: now,
    });
    const apiKey = "cua_test_key_gates";
    await ctx.db.insert("agentKeys", {
      agentId,
      keyHash: sha256Hex(apiKey),
      keyPrefix: apiKey.slice(0, 12),
      createdAt: now,
    });
    return { workspaceId, listId, todo, review, done, agentId, apiKey };
  });
  const alice = t.withIdentity(ALICE);
  const bob = t.withIdentity(BOB);
  await alice.mutation(api.gates.setStatusGate, { statusId: ids.done, gate: DOD });
  const taskId = await alice.mutation(api.tasks.create, { listId: ids.listId, title: "Ship it" });
  return { t, alice, bob, taskId, ...ids };
}

type Setup = Awaited<ReturnType<typeof setup>>;

async function gateRows(t: Setup["t"], taskId: Id<"tasks">) {
  return await t.run(async (ctx) => ({
    gates: await ctx.db.query("gates").withIndex("by_task", (q) => q.eq("taskId", taskId)).collect(),
    evidence: await ctx.db.query("gateEvidence").collect(),
  }));
}

async function statusOf(t: Setup["t"], taskId: Id<"tasks">) {
  return await t.run(async (ctx) => (await ctx.db.get(taskId))!.statusId);
}

describe("a column's gate", () => {
  it("refuses an agent's move with what is missing, and writes nothing", async () => {
    const { t, taskId, done, apiKey } = await setup();
    await expect(
      t.mutation(api.agentApi.updateTask, { apiKey, taskId, statusId: done }),
    ).rejects.toThrow(/Definition of Done needs: Review \(0 of 1\), Demo\. Call read_gate/);
    expect(await gateRows(t, taskId)).toEqual({ gates: [], evidence: [] });
  });

  it("refuses a person's move too until it is ready", async () => {
    const { t, alice, taskId, done, todo } = await setup();
    await expect(
      alice.mutation(api.tasks.update, { taskId, statusId: done }),
    ).rejects.toThrow(/Definition of Done needs/);
    expect(await statusOf(t, taskId)).toBe(todo);
  });

  it("lets an agent claim evidence that does not count until somebody else verifies it", async () => {
    const { t, alice, bob, taskId, done, apiKey } = await setup();
    const { evidenceId, verified } = await t.mutation(api.agentApi.attachEvidence, {
      apiKey, taskId, statusId: done, criterionId: "demo", kind: "demo",
      url: "https://example.com/demo", note: "Walkthrough recorded",
    });
    expect(verified).toBe(false);
    let read = await t.query(api.agentApi.readGate, { apiKey, taskId });
    expect(read.gates[0].criteria.find((c) => c.id === "demo")?.state).toBe("claimed");

    // An agent has no way to verify: the tool does not exist, and the
    // human mutation needs a person signed in.
    await expect(t.mutation(api.gates.verify, { evidenceId, result: "pass" })).rejects.toThrow();

    await bob.mutation(api.gates.verify, { evidenceId, result: "pass" });
    // Alice wrote the task; four-eyes keeps her vote out.
    await expect(
      alice.mutation(api.gates.vote, { taskId, statusId: done, criterionId: "review", result: "pass" }),
    ).rejects.toThrow(/other than the author/);
    await bob.mutation(api.gates.vote, { taskId, statusId: done, criterionId: "review", result: "pass" });
    read = await t.query(api.agentApi.readGate, { apiKey, taskId });
    expect(read.gates[0].state).toBe("ready");

    // Ready is not passed for an agent: a person decides.
    await expect(
      t.mutation(api.agentApi.updateTask, { apiKey, taskId, statusId: done }),
    ).rejects.toThrow(/ready for a person to decide/);

    // A person moving a ready gate IS deciding Go.
    await alice.mutation(api.tasks.update, { taskId, statusId: done });
    expect(await statusOf(t, taskId)).toBe(done);
    const { gates } = await gateRows(t, taskId);
    expect(gates[0].decision).toMatchObject({ verdict: "go", byType: "user", byId: ALICE.subject });
  });

  it("never lets a person verify their own claim", async () => {
    const { t, bob, taskId, done } = await setup();
    await bob.mutation(api.gates.attach, { taskId, statusId: done, criterionId: "demo", kind: "demo" });
    const { evidence } = await gateRows(t, taskId);
    await expect(
      bob.mutation(api.gates.verify, { evidenceId: evidence[0]._id, result: "pass" }),
    ).rejects.toThrow(/other than the person who claimed it/);
  });

  it("records a waiver beside the criteria and changes none of them", async () => {
    const { t, alice, taskId, done } = await setup();
    const before = (await alice.query(api.gates.forTask, { taskId }))[0];
    await expect(
      alice.mutation(api.gates.decide, { taskId, statusId: done, verdict: "go" }),
    ).rejects.toThrow(/waiver needs a reason/);
    expect(await gateRows(t, taskId)).toEqual({ gates: [], evidence: [] });

    await alice.mutation(api.gates.decide, {
      taskId, statusId: done, verdict: "go", note: "Hotfix for the outage",
    });
    expect(await statusOf(t, taskId)).toBe(done);
    const { gates } = await gateRows(t, taskId);
    expect(gates[0].decision).toMatchObject({
      verdict: "go",
      waived: ["review", "demo"],
      note: "Hotfix for the outage",
    });
    // The record reads exactly what it read before: nothing was met.
    const after = await t.run(async (ctx) => {
      const { resolveGate } = await import("../convex/_gates");
      const task = (await ctx.db.get(taskId))!;
      return (await resolveGate(ctx, task, done))!.view;
    });
    for (const c of after.criteria) {
      const was = before.criteria.find((x) => x.id === c.id)!;
      expect({ state: c.state, have: c.have }).toEqual({ state: was.state, have: was.have });
      expect(c.waived).toBe(true);
    }
  });

  it("a Hold stops even a person's move, and only a person changes it", async () => {
    const { t, alice, taskId, done, apiKey } = await setup();
    await alice.mutation(api.gates.decide, { taskId, statusId: done, verdict: "hold" });
    await expect(
      alice.mutation(api.tasks.update, { taskId, statusId: done }),
    ).rejects.toThrow(/decided Hold/);
    await expect(
      t.mutation(api.agentApi.requestGate, { apiKey, taskId, statusId: done }),
    ).rejects.toThrow(/Only a person reopens it/);
  });

  it("after Rework, asking again is a new round", async () => {
    const { t, alice, taskId, done, apiKey } = await setup();
    await t.mutation(api.agentApi.attachEvidence, {
      apiKey, taskId, statusId: done, criterionId: "demo", kind: "demo",
    });
    await alice.mutation(api.gates.decide, { taskId, statusId: done, verdict: "rework" });
    await t.mutation(api.agentApi.requestGate, { apiKey, taskId, statusId: done, note: "Fixed" });
    const { gates } = await gateRows(t, taskId);
    expect(gates).toHaveLength(2);
    expect(gates.filter((g) => g.supersededAt === undefined)).toHaveLength(1);
    const read = await t.query(api.agentApi.readGate, { apiKey, taskId });
    expect(read.gates[0].criteria.find((c) => c.id === "demo")?.state).toBe("missing");
  });

  it("leaving the column supersedes its gate, so coming back is decided again", async () => {
    const { t, alice, taskId, done, todo } = await setup();
    await alice.mutation(api.gates.decide, { taskId, statusId: done, verdict: "go", note: "Ship" });
    await alice.mutation(api.tasks.update, { taskId, statusId: todo });
    await expect(
      alice.mutation(api.tasks.update, { taskId, statusId: done }),
    ).rejects.toThrow(/Definition of Done needs/);
  });

  it("no other door: not a create into the column, not an automation", async () => {
    const { t, alice, taskId, listId, done, todo } = await setup();
    await expect(
      alice.mutation(api.tasks.create, { listId, title: "Straight in", statusId: done }),
    ).rejects.toThrow(/through its gate/);
    await t.run(async (ctx) => {
      await ctx.db.insert("listAutomations", {
        listId,
        trigger: "task_created",
        action: { kind: "set_status", statusId: done },
        enabled: true,
        createdAt: Date.now(),
      });
    });
    const next = await alice.mutation(api.tasks.create, { listId, title: "Automated" });
    expect(await statusOf(t, next)).toBe(todo);
    expect(await statusOf(t, taskId)).toBe(todo);
  });

  it("an agent can raise a gate where there is none, never lower one; a person can", async () => {
    const { t, alice, taskId, review, apiKey } = await setup();
    const { gate } = await t.mutation(api.agentApi.requestGate, {
      apiKey,
      taskId,
      statusId: review,
      title: "Design review",
      criteria: [{ id: "eyes", kind: "approvals", min: 2 }],
    });
    expect(gate).toMatchObject({ title: "Design review", decider: "people", state: "gathering" });
    await expect(
      t.mutation(api.agentApi.updateTask, { apiKey, taskId, statusId: review }),
    ).rejects.toThrow(/Design review needs: 2 approvals \(0 of 2\)/);
    await alice.mutation(api.gates.withdraw, { gateId: gate!.gateId! });
    await t.mutation(api.agentApi.updateTask, { apiKey, taskId, statusId: review });
    expect(await statusOf(t, taskId)).toBe(review);
  });

  it("an automatic gate opens itself when ready", async () => {
    const { t, alice, taskId, review, apiKey } = await setup();
    await alice.mutation(api.gates.setStatusGate, {
      statusId: review,
      gate: { title: "Checklist", decider: "auto", criteria: [{ id: "list", kind: "checklist" }] },
    });
    await t.run(async (ctx) => {
      await ctx.db.patch(taskId, { checklist: [{ id: "a", text: "Tests", done: false }] });
    });
    await expect(
      t.mutation(api.agentApi.updateTask, { apiKey, taskId, statusId: review }),
    ).rejects.toThrow(/Checklist needs: Checklist done/);
    await t.run(async (ctx) => {
      await ctx.db.patch(taskId, { checklist: [{ id: "a", text: "Tests", done: true }] });
    });
    await t.mutation(api.agentApi.updateTask, { apiKey, taskId, statusId: review });
    const { gates } = await gateRows(t, taskId);
    expect(gates[0].decision).toMatchObject({ verdict: "go", byType: "system" });
  });

  it("refuses a gate nobody inside Operate could open", async () => {
    const { alice, review } = await setup();
    await expect(
      alice.mutation(api.gates.setStatusGate, {
        statusId: review,
        gate: { ...DOD, decider: "external" },
      }),
    ).rejects.toThrow(/needs a title/);
  });
});
