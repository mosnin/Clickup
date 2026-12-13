import { describe, expect, it } from "vitest";
import { convexTest } from "convex-test";
import schema from "../convex/schema";
import { api } from "../convex/_generated/api";
import { sha256Hex } from "../convex/_agentAuth";
import { resolveEnvelope } from "../convex/dataStream";
import type { Id } from "../convex/_generated/dataModel";
import { describeQuery, dimensionsFor, measuresFor, normalizeQuery } from "../src/lib/data-stream";
import { fieldsFor, shapesFor } from "../src/lib/panel";
import { presetPanel } from "../src/lib/panel-intent";

// The ops desk's "finished work" feed is a panel source, not a page: what
// agents finished, newest first, each with the task page's own undo while it
// still applies, and a line for what is new since this person last looked.

const modules = import.meta.glob("../convex/**/*.*s");
const ALICE = { subject: "user_alice" };
const BOB = { subject: "user_bob" };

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
      name: "Finance",
      parentType: "space",
      parentId: spaceId,
      position: 0,
      createdAt: now,
    });
    const todo = await ctx.db.insert("listStatuses", {
      listId, name: "To Do", color: "#aaa", category: "open", position: 0, createdAt: now,
    });
    const done = await ctx.db.insert("listStatuses", {
      listId, name: "Done", color: "#0f0", category: "complete", position: 1, createdAt: now,
    });
    const closed = await ctx.db.insert("listStatuses", {
      listId, name: "Closed", color: "#999", category: "closed", position: 2, createdAt: now,
    });
    const agentId = await ctx.db.insert("agents", {
      name: "Clerk",
      parentType: "workspace",
      parentId: workspaceId,
      status: "active",
      createdByClerkId: ALICE.subject,
      createdAt: now,
    });
    const apiKey = "cua_test_key_finished";
    await ctx.db.insert("agentKeys", {
      agentId,
      keyHash: sha256Hex(apiKey),
      keyPrefix: apiKey.slice(0, 12),
      createdAt: now,
    });
    return { workspaceId, spaceId, listId, todo, done, closed, agentId, apiKey };
  });
  return { t, alice: t.withIdentity(ALICE), bob: t.withIdentity(BOB), ...ids };
}

type Setup = Awaited<ReturnType<typeof setup>>;

const FINISHED = { from: "finished", filter: { window: "7d" }, limit: 12 };

async function feed(s: Setup, as = s.alice) {
  return await as.query(api.dataStream.resolve, {
    scopeType: "workspace",
    scopeId: s.workspaceId,
    query: FINISHED,
  });
}

async function agentFinishes(s: Setup, title: string) {
  const taskId = await s.alice.mutation(api.tasks.create, { listId: s.listId, title, statusId: s.todo });
  await s.t.mutation(api.agentApi.updateTask, { apiKey: s.apiKey, taskId, statusId: s.done });
  return taskId;
}

describe("the vocabulary", () => {
  it("is a closed source with a list preset", () => {
    expect(normalizeQuery(FINISHED).from).toBe("finished");
    expect(dimensionsFor("finished")).toContain("completed_day");
    expect(measuresFor("finished")).toEqual(["count"]);
    expect(shapesFor("finished")).toContain("list");
    expect(fieldsFor("finished").map((f) => f.key)).toContain("putBack");
    expect(describeQuery(normalizeQuery(FINISHED))).toContain("work agents finished");
    const preset = presetPanel("finished")!;
    expect(preset.query.from).toBe("finished");
    expect(preset.fields).toEqual(["agent", "when", "putBack"]);
  });
});

describe("what agents finished", () => {
  it("lists an agent's completion with its undo, and not a person's", async () => {
    const s = await setup();
    const byAgent = await agentFinishes(s, "Reconcile March");
    const mine = await s.alice.mutation(api.tasks.create, { listId: s.listId, title: "Mine", statusId: s.todo });
    await s.alice.mutation(api.tasks.update, { taskId: mine, statusId: s.done });

    const env = await feed(s);
    expect(env.rows.map((r) => r.id)).toEqual([byAgent]);
    expect(env.rows[0]).toMatchObject({
      title: "Reconcile March",
      href: `/dashboard/l/${s.listId}/t/${byAgent}`,
      meta: { agent: "Clerk", list: "Finance", putBack: byAgent, unseen: true },
    });
    expect(env.scalar).toBe(1);
  });

  it("drops the undo once someone changed it since, and the row once it reopened", async () => {
    const s = await setup();
    const a = await agentFinishes(s, "A");
    const b = await agentFinishes(s, "B");
    // Someone moved B on after the agent: putting it back would clobber them.
    await s.alice.mutation(api.tasks.update, { taskId: b, statusId: s.closed });
    let rows = (await feed(s)).rows;
    expect(rows.find((r) => r.id === b)?.meta.putBack).toBeNull();
    expect(rows.find((r) => r.id === a)?.meta.putBack).toBe(a);

    // Putting A back reopens it, so it is no longer finished work.
    await s.alice.mutation(api.tasks.revertAgentChange, { taskId: a });
    rows = (await feed(s)).rows;
    expect(rows.map((r) => r.id)).toEqual([b]);
  });

  it("drops work a person reopened and finished again after the agent", async () => {
    const s = await setup();
    const a = await agentFinishes(s, "A");
    await s.alice.mutation(api.tasks.update, { taskId: a, statusId: s.todo });
    await s.alice.mutation(api.tasks.update, { taskId: a, statusId: s.done });
    expect((await feed(s)).rows).toEqual([]);
  });

  it("marks what is new since you last looked, per person, only forward", async () => {
    const s = await setup();
    await agentFinishes(s, "A");
    await s.alice.mutation(api.userSettings.markFinishedSeen, { at: Date.now() });
    expect((await feed(s)).rows[0].meta.unseen).toBe(false);
    // Bob has not looked.
    expect((await feed(s, s.bob)).rows[0].meta.unseen).toBe(true);
    // An old tab cannot mark it unread again.
    await s.alice.mutation(api.userSettings.markFinishedSeen, { at: 0 });
    expect((await feed(s)).rows[0].meta.unseen).toBe(false);
  });

  it("counts only the claim's own project when grading narrows it", async () => {
    const s = await setup();
    // Agent completions in project A, project B, and a private space Alice is
    // not in. Grading reads every list (unscoped) and narrows to project A.
    const ids = await s.t.run(async (ctx) => {
      const now = Date.now();
      const inList = async (parentType: "project" | "space", parentId: string, title: string) => {
        const listId = await ctx.db.insert("lists", { name: title, parentType, parentId, position: 0, createdAt: now });
        const statusId = await ctx.db.insert("listStatuses", {
          listId, name: "Done", color: "#0f0", category: "complete", position: 0, createdAt: now,
        });
        const taskId = await ctx.db.insert("tasks", {
          listId, title, statusId, position: 0, createdByClerkId: s.agentId, assigneeClerkIds: [],
          priority: "normal", createdAt: now,
        } as never);
        await ctx.db.insert("events", {
          scopeType: "workspace", scopeId: s.workspaceId, type: "task.completed",
          actorType: "agent", actorId: s.agentId, actorName: "Clerk",
          entityType: "task", entityId: taskId, listId, createdAt: now,
        } as never);
      };
      const projectA = await ctx.db.insert("projects", { name: "A", spaceId: s.spaceId, position: 0, createdAt: now });
      const projectB = await ctx.db.insert("projects", { name: "B", spaceId: s.spaceId, position: 1, createdAt: now });
      const hidden = await ctx.db.insert("spaces", {
        name: "Board", parentType: "workspace", parentId: s.workspaceId, position: 1, createdAt: now,
        private: true, createdByClerkId: ALICE.subject, memberClerkIds: [ALICE.subject],
      });
      await inList("project", projectA, "In A");
      await inList("project", projectB, "In B");
      await inList("space", hidden, "Private");
      return { projectA };
    });
    const graded = await s.t.run((ctx) =>
      resolveEnvelope(
        ctx,
        {
          scopeType: "workspace",
          scopeId: s.workspaceId,
          query: { ...FINISHED, filter: { ...FINISHED.filter, scopeToKind: "project", scopeToId: ids.projectA as Id<"projects"> } },
          unscoped: true,
        },
        "",
      ),
    );
    expect(graded.scalar).toBe(1);
    expect(graded.rows.map((r) => r.title)).toEqual(["In A"]);
    // And Bob's own feed never sees the private space he is not in.
    expect((await feed(s, s.bob)).rows.map((r) => r.title).sort()).toEqual(["In A", "In B"]);
  });

  it("answers only inside the scope", async () => {
    const s = await setup();
    await agentFinishes(s, "A");
    // A stranger gets the empty answer resolve gives any scope they cannot read.
    expect((await feed(s, s.t.withIdentity({ subject: "user_eve" }))).rows).toEqual([]);
  });
});
