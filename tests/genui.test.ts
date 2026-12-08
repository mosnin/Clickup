import { describe, expect, it } from "vitest";
import { convexTest } from "convex-test";
import schema from "../convex/schema";
import { api } from "../convex/_generated/api";
import { sha256Hex } from "../convex/_agentAuth";
import { seedDefaultStatuses } from "../convex/listStatuses";
import { checkProgram, GENUI_TOOL_DESCRIPTION, genuiSignatures, library, MAX_PROGRAM } from "../src/lib/genui";
import { CORE_NAMES } from "../src/lib/genui/client";

// Generated cards in chat (Podium's docs/GENUI.md). What is pinned here is the boundary:
//
//  1. The vocabulary is closed, generated once, and taught from that one place:
//     the MCP tool's description is the library's own signatures.
//  2. A card can only draw. Query and Mutation are refused, so is anything that
//     isn't a Card at the root; unknown pieces degrade instead of failing.
//  3. Cards go through the one core every writer uses: agents only, channels
//     only, stored as the program alone.
//  4. A Task card reads through the same access check as the task page.

const modules = import.meta.glob("../convex/**/*.*s");

const ALICE = { subject: "user_alice" };
const OUTSIDER = { subject: "user_outsider" };
const AGENT_KEY = "cua_genui_test_key_00000000000";

const CARD = `root = Card([s, m], "Deploy 412")
s = Status("api-gateway", "done", "Out everywhere")
m = Metrics([Metric("Error rate", "0.3%", "-1.9 pts", "down")])`;

describe("the vocabulary", () => {
  it("teaches every component, generated from the library", () => {
    for (const name of [...CORE_NAMES, "Task"]) expect(genuiSignatures).toContain(`${name}(`);
    expect(GENUI_TOOL_DESCRIPTION).toContain(genuiSignatures);
  });

  it("has no prop that is markup, a script, a style or an action", () => {
    const schemaText = JSON.stringify(library.toJSONSchema()).toLowerCase();
    for (const word of ["html", "script", "style", "onclick", "action", "href"]) expect(schemaText).not.toContain(`"${word}"`);
  });

  it("keeps argument order (stored programs depend on it)", () => {
    expect(genuiSignatures).toMatch(/Status\(title: string, state: [^,]+, detail\?: string\)/);
    expect(genuiSignatures).toMatch(/Task\(id: string\)/);
  });
});

describe("checkProgram", () => {
  it("accepts a card", () => {
    const c = checkProgram(CARD);
    expect(c.ok).toBe(true);
    if (c.ok) expect(c.card).toEqual({ type: "genui", v: 1, program: CARD });
  });

  it("refuses anything that reads or changes data", () => {
    expect(checkProgram(`root = Card([t])\nt = Text(q)\nq = Query("list_tasks", {})`).ok).toBe(false);
    expect(checkProgram(`root = Card([])\nm = Mutation("delete_task", {})`).ok).toBe(false);
  });

  it("refuses a root that isn't a Card, an empty program and an oversized one", () => {
    expect(checkProgram(`root = Text("hi")`).ok).toBe(false);
    expect(checkProgram("   ").ok).toBe(false);
    expect(checkProgram(42).ok).toBe(false);
    expect(checkProgram(`root = Card([Text("${"x".repeat(MAX_PROGRAM)}")])`).ok).toBe(false);
  });

  it("degrades an unknown component to a warning instead of failing", () => {
    const c = checkProgram(`root = Card([a, b])\na = Text("kept")\nb = Iframe("https://example.com")`);
    expect(c.ok).toBe(true);
    if (c.ok) expect(c.warnings.length).toBeGreaterThan(0);
  });
});

async function seed() {
  const t = convexTest(schema, modules);
  const ids = await t.run(async (ctx) => {
    for (const u of [ALICE, OUTSIDER]) {
      await ctx.db.insert("users", { clerkId: u.subject, email: `${u.subject}@example.com`, name: u.subject });
    }
    const workspaceId = await ctx.db.insert("workspaces", { name: "Acme", slug: "acme", ownerClerkId: ALICE.subject, createdAt: Date.now() });
    await ctx.db.insert("memberships", { userClerkId: ALICE.subject, workspaceId, role: "owner", joinedAt: Date.now() });
    const spaceId = await ctx.db.insert("spaces", { name: "HQ", parentType: "workspace", parentId: workspaceId, position: 0, createdAt: Date.now() });
    const projectId = await ctx.db.insert("projects", { name: "Launch", spaceId, position: 0, createdAt: Date.now() });
    const listId = await ctx.db.insert("lists", { name: "Backlog", parentType: "project", parentId: projectId, position: 0, createdAt: Date.now() });
    const [, doing] = await seedDefaultStatuses(ctx, listId);
    const taskId = await ctx.db.insert("tasks", {
      listId,
      title: "Patch retry backoff",
      statusId: doing,
      assigneeClerkIds: [],
      createdByClerkId: ALICE.subject,
      position: 0,
      createdAt: 0,
    });
    const agentId = await ctx.db.insert("agents", {
      name: "Scout",
      parentType: "workspace",
      parentId: workspaceId,
      status: "active",
      createdByClerkId: ALICE.subject,
      createdAt: Date.now(),
    });
    await ctx.db.insert("agentKeys", { agentId, keyHash: sha256Hex(AGENT_KEY), keyPrefix: AGENT_KEY.slice(0, 12), createdAt: Date.now() });
    return { workspaceId, listId, taskId };
  });
  const channelId = await t.withIdentity(ALICE).mutation(api.channels.create, { scopeType: "workspace", scopeId: ids.workspaceId, name: "launch" });
  return { t, channelId, ...ids };
}

describe("cards on messages", () => {
  it("an agent's card is stored as the program alone and read back with the message", async () => {
    const { t, channelId } = await seed();
    await t.mutation(api.agentApi.addComment, { apiKey: AGENT_KEY, parentType: "channel", parentId: channelId, body: "Deploy 412 is out.", ui: `  ${CARD}\n` });
    const thread = await t.withIdentity(ALICE).query(api.chat.thread, { channelId });
    expect(thread!.messages[0]).toMatchObject({ body: "Deploy 412 is out.", authorIsAgent: true, ui: { type: "genui", v: 1, program: CARD } });
  });

  it("refuses a card that reads data, and posts nothing", async () => {
    const { t, channelId } = await seed();
    await expect(
      t.mutation(api.agentApi.addComment, { apiKey: AGENT_KEY, parentType: "channel", parentId: channelId, body: "Here.", ui: `root = Card([])\nq = Query("list_tasks", {})` }),
    ).rejects.toThrow(/Query or Mutation/);
    expect((await t.withIdentity(ALICE).query(api.chat.thread, { channelId }))!.messages).toHaveLength(0);
  });

  it("only in channels", async () => {
    const { t, taskId } = await seed();
    await expect(t.mutation(api.agentApi.addComment, { apiKey: AGENT_KEY, parentType: "task", parentId: taskId, body: "Here.", ui: CARD })).rejects.toThrow(/channels/);
  });

  it("people can't post one: their write path takes no card, and the core refuses a person's", async () => {
    const { t, channelId } = await seed();
    await expect(
      t.withIdentity(ALICE).mutation(api.messages.create, { parentType: "channel", parentId: channelId, body: "Hi", ui: CARD } as never),
    ).rejects.toThrow();
    const { createMessageCore } = await import("../convex/messages");
    await expect(
      t.run((ctx) => createMessageCore(ctx, { parentType: "channel", parentId: channelId, body: "Hi", ui: CARD }, { type: "user", id: ALICE.subject, name: "Alice" }, null)),
    ).rejects.toThrow(/Only agents/);
  });
});

describe("the Task card", () => {
  it("shows a task the viewer can open, and nothing for anyone else or a made-up id", async () => {
    const { t, taskId, listId } = await seed();
    expect(await t.withIdentity(ALICE).query(api.tasks.card, { id: taskId })).toMatchObject({
      title: "Patch retry backoff",
      status: { category: "in_progress" },
      href: `/dashboard/l/${listId}/t/${taskId}`,
    });
    expect(await t.withIdentity(OUTSIDER).query(api.tasks.card, { id: taskId })).toBeNull();
    expect(await t.withIdentity(ALICE).query(api.tasks.card, { id: "not-a-task" })).toBeNull();
  });
});
