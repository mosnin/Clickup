import { afterEach, describe, expect, it, vi } from "vitest";
import { convexTest } from "convex-test";
import schema from "../convex/schema";
import { api, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";

// A private space is closed to every workspace member who is not its creator,
// a listed member or the workspace owner. Each read below aggregates across a
// workspace, so each one has to ask `canAccessSpace` (through `visibleSpaces`)
// rather than stopping at workspace membership. The probe is one title that
// must never appear in what an excluded member is handed.

const modules = import.meta.glob("../convex/**/*.*s");

const OWNER = { subject: "user_owner", email: "owner@acme.test" };
const CREATOR = { subject: "user_creator", email: "creator@acme.test" };
const ADMIN = { subject: "user_admin", email: "admin@acme.test" };
const MEMBER = { subject: "user_member", email: "member@acme.test" };

const SECRET = "Zephyr acquisition";

async function seed() {
  const t = convexTest(schema, modules);
  const workspaceId = await t.run(async (ctx) => {
    for (const u of [OWNER, CREATOR, ADMIN, MEMBER]) {
      await ctx.db.insert("users", { clerkId: u.subject, email: u.email });
    }
    const workspaceId = await ctx.db.insert("workspaces", {
      name: "Acme",
      slug: "acme",
      ownerClerkId: OWNER.subject,
      createdAt: Date.now(),
    });
    for (const [u, role] of [
      [OWNER, "owner"],
      [CREATOR, "member"],
      [ADMIN, "admin"],
      [MEMBER, "member"],
    ] as const) {
      await ctx.db.insert("memberships", {
        workspaceId,
        userClerkId: u.subject,
        role,
        joinedAt: Date.now(),
      });
    }
    return workspaceId;
  });

  const secretSpaceId = await t.withIdentity(CREATOR).mutation(api.spaces.create, {
    name: `${SECRET} space`,
    parentType: "workspace",
    parentId: workspaceId,
  });
  await t.withIdentity(CREATOR).mutation(api.spaces.updateMeta, {
    spaceId: secretSpaceId,
    private: true,
  });
  const secretListId = await t.withIdentity(CREATOR).mutation(api.lists.create, {
    name: `${SECRET} list`,
    parentType: "space",
    parentId: secretSpaceId,
  });
  const secretTaskId = await t.withIdentity(CREATOR).mutation(api.tasks.create, {
    listId: secretListId,
    title: `${SECRET} task`,
  });

  const openSpaceId = await t.withIdentity(CREATOR).mutation(api.spaces.create, {
    name: "Open space",
    parentType: "workspace",
    parentId: workspaceId,
  });
  const openListId = await t.withIdentity(CREATOR).mutation(api.lists.create, {
    name: "Open list",
    parentType: "space",
    parentId: openSpaceId,
  });
  const openTaskId = await t.withIdentity(CREATOR).mutation(api.tasks.create, {
    listId: openListId,
    title: "Zephyr kickoff",
  });

  // Work in the private space that is not in a list: a project (its name is
  // the event's title) and a message in the space's own chat.
  await t.withIdentity(CREATOR).mutation(api.projects.create, {
    spaceId: secretSpaceId,
    name: `${SECRET} project`,
  });
  await t.withIdentity(CREATOR).mutation(api.messages.create, {
    parentType: "space",
    parentId: secretSpaceId,
    body: `${SECRET} chat`,
  });

  return { t, workspaceId, secretSpaceId, secretListId, secretTaskId, openTaskId };
}

const savedOpenAiKey = process.env.OPENAI_API_KEY;
afterEach(() => {
  vi.unstubAllGlobals();
  if (savedOpenAiKey === undefined) delete process.env.OPENAI_API_KEY;
  else process.env.OPENAI_API_KEY = savedOpenAiKey;
});

describe("private spaces stay private on aggregate reads", () => {
  it("the command palette's task search", async () => {
    const { t } = await seed();
    const member = await t
      .withIdentity(MEMBER)
      .query(api.tasks.quickSearch, { text: "zephyr" });
    expect(member.map((r) => r.title)).toEqual(["Zephyr kickoff"]);

    const creator = await t
      .withIdentity(CREATOR)
      .query(api.tasks.quickSearch, { text: "zephyr" });
    expect(creator.map((r) => r.title).sort()).toEqual(
      [`${SECRET} task`, "Zephyr kickoff"].sort(),
    );
  });

  it("the composer's # menu", async () => {
    const { t, workspaceId } = await seed();
    const member = await t
      .withIdentity(MEMBER)
      .query(api.chat.referenceTargets, {
        scopeType: "workspace",
        scopeId: workspaceId,
      });
    expect(JSON.stringify(member)).not.toContain(SECRET);
    expect(member.map((r) => r.label)).toContain("Open list");

    const owner = await t
      .withIdentity(OWNER)
      .query(api.chat.referenceTargets, {
        scopeType: "workspace",
        scopeId: workspaceId,
      });
    expect(owner.map((r) => r.label)).toContain(`${SECRET} list`);
  });

  it("the workspace export by an admin who is not in the space", async () => {
    const { t, workspaceId, secretTaskId, openTaskId } = await seed();
    // An agent woken about each task: the delivery names the task.
    await t.run(async (ctx) => {
      const agentId = await ctx.db.insert("agents", {
        name: "Worker",
        parentType: "workspace",
        parentId: workspaceId,
        status: "active",
        createdByClerkId: CREATOR.subject,
        createdAt: Date.now(),
      });
      for (const taskId of [secretTaskId, openTaskId]) {
        await ctx.db.insert("agentPingDeliveries", {
          workspaceId,
          scopeType: "workspace",
          scopeId: workspaceId,
          sourceKind: "task_assignment",
          agentId,
          taskId,
          type: "task.assigned",
          payload: {},
          status: "delivered",
          attempts: 1,
          createdAt: Date.now(),
        });
      }
    });
    const admin = await t
      .withIdentity(ADMIN)
      .query(api.dataExport.exportWorkspace, { workspaceId });
    expect(JSON.stringify(admin)).not.toContain(SECRET);
    expect(JSON.stringify(admin)).toContain("Zephyr kickoff");
    expect(admin.agentWakeDeliveries.map((d) => d.taskId)).toEqual([openTaskId]);

    // The owner can enter every private space, so the owner's export is whole.
    const owner = await t
      .withIdentity(OWNER)
      .query(api.dataExport.exportWorkspace, { workspaceId });
    expect(JSON.stringify(owner)).toContain(`${SECRET} task`);
    expect(owner.agentWakeDeliveries).toHaveLength(2);
  });

  it("Home's project cards and ticker", async () => {
    const { t } = await seed();
    const member = await t.withIdentity(MEMBER).query(api.homeOverview.get, {});
    expect(JSON.stringify(member)).not.toContain(SECRET);
    expect(JSON.stringify(member)).toContain("Zephyr kickoff");

    const creator = await t.withIdentity(CREATOR).query(api.homeOverview.get, {});
    expect(JSON.stringify(creator)).toContain(`${SECRET} task`);
  });

  it("Home's ticker, for events that are not in a list", async () => {
    const { t } = await seed();
    const creator = await t.withIdentity(CREATOR).query(api.homeOverview.get, {});
    const creatorTicker = JSON.stringify(creator?.ticker);
    expect(creatorTicker).toContain("project.created");
    expect(creatorTicker).toContain("comment.created");

    const member = await t.withIdentity(MEMBER).query(api.homeOverview.get, {});
    expect(member).not.toBeNull();
    const types = (member?.ticker ?? []).map((e) => e.type);
    expect(types).not.toContain("project.created");
    expect(types).not.toContain("comment.created");
    expect(JSON.stringify(member)).not.toContain(SECRET);
  });

  it("the activity feed", async () => {
    const { t, workspaceId } = await seed();
    for (const args of [{}, { scopeType: "workspace" as const, scopeId: workspaceId }]) {
      const member = await t.withIdentity(MEMBER).query(api.events.feed, args);
      expect(JSON.stringify(member)).not.toContain(SECRET);
      expect(JSON.stringify(member)).toContain("Zephyr kickoff");

      const creator = await t.withIdentity(CREATOR).query(api.events.feed, args);
      const titles = JSON.stringify(creator);
      expect(titles).toContain(`${SECRET} task`);
      expect(titles).toContain(`${SECRET} project`);
    }
  });

  it("the activity feed is not crowded out by private work", async () => {
    const { t, workspaceId, secretListId, secretTaskId } = await seed();
    await t.run(async (ctx) => {
      for (let i = 0; i < 30; i++) {
        await ctx.db.insert("events", {
          scopeType: "workspace",
          scopeId: workspaceId,
          type: "task.updated",
          actorType: "user",
          actorId: CREATOR.subject,
          actorName: "Creator",
          entityType: "task",
          entityId: secretTaskId,
          entityTitle: `${SECRET} task`,
          listId: secretListId,
          createdAt: Date.now() + 1000 + i,
        });
      }
    });
    const feed = await t.withIdentity(MEMBER).query(api.events.feed, {
      scopeType: "workspace",
      scopeId: workspaceId,
      limit: 10,
    });
    expect(JSON.stringify(feed)).not.toContain(SECRET);
    expect(JSON.stringify(feed)).toContain("Zephyr kickoff");
  });

  it("Home and an activity panel are not crowded out by private work", async () => {
    const { t, workspaceId, secretListId, secretTaskId } = await seed();
    await t.run(async (ctx) => {
      for (let i = 0; i < 510; i++) {
        await ctx.db.insert("events", {
          scopeType: "workspace",
          scopeId: workspaceId,
          type: "task.updated",
          actorType: "user",
          actorId: CREATOR.subject,
          actorName: "Creator",
          entityType: "task",
          entityId: secretTaskId,
          entityTitle: `${SECRET} task`,
          listId: secretListId,
          createdAt: Date.now() + 1000 + i,
        });
      }
    });
    const home = await t.withIdentity(MEMBER).query(api.homeOverview.get, {});
    expect(JSON.stringify(home?.ticker)).toContain("Zephyr kickoff");
    expect(JSON.stringify(home)).not.toContain(SECRET);

    const panel = await t.withIdentity(MEMBER).query(api.dataStream.resolve, {
      scopeType: "workspace",
      scopeId: workspaceId,
      query: { from: "activity", limit: 60 },
    });
    expect(JSON.stringify(panel.rows)).toContain("Zephyr kickoff");
    expect(JSON.stringify(panel.rows)).not.toContain(SECRET);
  });

  it("the activity feed after the private list is deleted", async () => {
    const { t, workspaceId, secretListId } = await seed();
    await t.withIdentity(CREATOR).mutation(api.lists.remove, { listId: secretListId });
    const args = { scopeType: "workspace" as const, scopeId: workspaceId };

    // The space is still there and named on every event, so the people who
    // can open it keep the history, deletion included.
    for (const who of [CREATOR, OWNER]) {
      const feed = await t.withIdentity(who).query(api.events.feed, args);
      const types = feed.map((e) => e.type);
      expect(types).toContain("list.deleted");
      expect(types).toContain("task.created");
    }
    for (const who of [MEMBER, ADMIN]) {
      const feed = await t.withIdentity(who).query(api.events.feed, args);
      expect(JSON.stringify(feed)).not.toContain(SECRET);
    }
  });

  it("an older event whose list is gone reaches only the workspace owner", async () => {
    const { t, workspaceId, secretListId } = await seed();
    await t.run(async (ctx) => {
      await ctx.db.insert("events", {
        scopeType: "workspace",
        scopeId: workspaceId,
        type: "task.created",
        actorType: "user",
        actorId: CREATOR.subject,
        actorName: "Creator",
        entityType: "task",
        entityId: "gone",
        entityTitle: `${SECRET} old task`,
        listId: secretListId,
        createdAt: Date.now(),
      });
      await ctx.db.delete(secretListId);
    });
    const args = { scopeType: "workspace" as const, scopeId: workspaceId };
    const owner = await t.withIdentity(OWNER).query(api.events.feed, args);
    expect(JSON.stringify(owner)).toContain(`${SECRET} old task`);
    for (const who of [CREATOR, ADMIN, MEMBER]) {
      const feed = await t.withIdentity(who).query(api.events.feed, args);
      expect(JSON.stringify(feed)).not.toContain(`${SECRET} old task`);
    }
  });

  it("an activity panel", async () => {
    const { t, workspaceId } = await seed();
    const query = { from: "activity", limit: 60 };
    const member = await t.withIdentity(MEMBER).query(api.dataStream.resolve, {
      scopeType: "workspace",
      scopeId: workspaceId,
      query,
    });
    expect(JSON.stringify(member.rows)).not.toContain(SECRET);
    expect(JSON.stringify(member.rows)).toContain("Zephyr kickoff");

    const creator = await t.withIdentity(CREATOR).query(api.dataStream.resolve, {
      scopeType: "workspace",
      scopeId: workspaceId,
      query,
    });
    expect(JSON.stringify(creator.rows)).toContain(`${SECRET} project`);
  });

  it("an agent's page", async () => {
    const { t, workspaceId, secretListId, secretTaskId } = await seed();
    // Agents are governed by their own fences, not the human-side space
    // check, so an agent can work in a private space.
    const agentId = await t.run(async (ctx) => {
      const agentId = await ctx.db.insert("agents", {
        name: "Worker",
        parentType: "workspace",
        parentId: workspaceId,
        status: "active",
        createdByClerkId: CREATOR.subject,
        createdAt: Date.now(),
      });
      await ctx.db.patch(secretTaskId, {
        claimedByActorId: agentId,
        claimedAt: Date.now(),
      });
      await ctx.db.insert("events", {
        scopeType: "workspace",
        scopeId: workspaceId,
        type: "task.updated",
        actorType: "agent",
        actorId: agentId,
        actorName: "Worker",
        entityType: "task",
        entityId: secretTaskId,
        entityTitle: `${SECRET} task`,
        listId: secretListId,
        createdAt: Date.now(),
      });
      return agentId;
    });

    const member = await t.withIdentity(MEMBER).query(api.agents.detail, { agentId });
    expect(member).not.toBeNull();
    expect(JSON.stringify(member)).not.toContain(SECRET);

    const creator = await t.withIdentity(CREATOR).query(api.agents.detail, { agentId });
    expect(creator?.events.map((e) => e.entityTitle)).toContain(`${SECRET} task`);
    expect(creator?.claimed.map((c) => c.title)).toContain(`${SECRET} task`);
  });

  it("removing an agent unassigns it in spaces the remover cannot open", async () => {
    const { t, workspaceId, secretTaskId } = await seed();
    const agentId = await t.run(async (ctx) => {
      const agentId = await ctx.db.insert("agents", {
        name: "Worker",
        parentType: "workspace",
        parentId: workspaceId,
        status: "active",
        createdByClerkId: CREATOR.subject,
        createdAt: Date.now(),
      });
      const task = await ctx.db.get(secretTaskId);
      await ctx.db.patch(secretTaskId, {
        assigneeClerkIds: [...(task?.assigneeClerkIds ?? []), agentId],
      });
      return agentId;
    });
    await t.withIdentity(ADMIN).mutation(api.agents.remove, { agentId });
    const task = await t.run((ctx) => ctx.db.get(secretTaskId));
    expect(task?.assigneeClerkIds).not.toContain(agentId);
  });

  it("Brain search is not crowded out by private matches", async () => {
    const { t, workspaceId, secretTaskId, openTaskId } = await seed();
    const unit = (a: number, b: number) => {
      const v = new Array<number>(1536).fill(0);
      v[0] = a;
      v[1] = b;
      return v;
    };
    await t.run(async (ctx) => {
      // Eight private matches closer to the question than the one open match.
      for (let i = 0; i < 8; i++) {
        await ctx.db.insert("embeddings", {
          parentType: "task",
          parentId: secretTaskId,
          scopeType: "workspace",
          scopeId: workspaceId,
          textPreview: `${SECRET} task`,
          embedding: unit(1, 0),
          updatedAt: Date.now(),
        });
      }
      await ctx.db.insert("embeddings", {
        parentType: "task",
        parentId: openTaskId,
        scopeType: "workspace",
        scopeId: workspaceId,
        textPreview: "Zephyr kickoff",
        embedding: unit(0.8, 0.6),
        updatedAt: Date.now(),
      });
    });
    process.env.OPENAI_API_KEY = "sk-test";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input instanceof Request ? input.url : input);
        const body = url.endsWith("/embeddings")
          ? {
              object: "list",
              data: [{ object: "embedding", index: 0, embedding: unit(1, 0) }],
              model: "text-embedding-3-small",
              usage: { prompt_tokens: 1, total_tokens: 1 },
            }
          : {
              id: "chatcmpl-test",
              object: "chat.completion",
              created: 0,
              model: "gpt-4o-mini",
              choices: [
                {
                  index: 0,
                  message: { role: "assistant", content: "Kickoff [1]" },
                  finish_reason: "stop",
                },
              ],
            };
        return new Response(JSON.stringify(body), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }),
    );
    const member = await t.withIdentity(MEMBER).action(api.ai.brainSearch, {
      scopeType: "workspace",
      scopeId: workspaceId,
      query: "zephyr",
    });
    expect(member.sources.map((s) => s.textPreview)).toEqual(["Zephyr kickoff"]);
  });

  it("Brain sources", async () => {
    const { t, workspaceId, secretTaskId, openTaskId } = await seed();
    const hits = [
      { parentType: "task" as const, parentId: secretTaskId as string, textPreview: `${SECRET} task` },
      { parentType: "task" as const, parentId: openTaskId as string, textPreview: "Zephyr kickoff" },
    ];
    const member = await t
      .withIdentity(MEMBER)
      .query(internal.aiDb._filterHitsForViewer, { hits });
    expect(member.map((h) => h.textPreview)).toEqual(["Zephyr kickoff"]);

    const creator = await t
      .withIdentity(CREATOR)
      .query(internal.aiDb._filterHitsForViewer, { hits });
    expect(creator).toHaveLength(2);

    // A comment on the private task is private too.
    const messageId = await t.run(async (ctx) =>
      ctx.db.insert("messages", {
        parentType: "task",
        parentId: secretTaskId,
        authorClerkId: CREATOR.subject,
        body: `${SECRET} terms`,
        createdAt: Date.now(),
      } as never),
    );
    const comment = await t
      .withIdentity(MEMBER)
      .query(internal.aiDb._filterHitsForViewer, {
        hits: [
          {
            parentType: "message",
            parentId: messageId as Id<"messages">,
            textPreview: `${SECRET} terms`,
          },
        ],
      });
    expect(comment).toEqual([]);
    void workspaceId;
  });
});
