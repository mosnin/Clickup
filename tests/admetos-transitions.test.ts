import { it, expect, vi, afterEach } from "vitest";
import { ADMETOS_EVENT_TYPES, buildEnvelope } from "../convex/_admetosBus";
import { CONSUMED_EVENT_TYPES } from "../convex/_admetosInbound";
import { api, internal } from "../convex/_generated/api";
import manifest from "../public/.well-known/admetos-app.json";
import agent from "./mcp-surface/operate.json";
import person from "./mcp-surface/operate-person.json";
import { DIRECTORY_EXCLUDED_TOOLS } from "@/lib/mcp-annotation-profile";
import { MCP_TOOL_NAMES } from "@/lib/mcp-tool-names";
import { fixture } from "./support/commitments";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});
it("matches both event sets exactly, with a distinct object for each work subject", () => {
  // Four local agent transitions intentionally share the public agent.updated event.
  const emitted = manifest.events.publishes.map((x) => x.type);
  const incoming = manifest.events.subscribes.map((x) => x.filter);
  expect([...new Set(Object.values(ADMETOS_EVENT_TYPES))].sort()).toEqual(
    emitted.sort(),
  );
  expect([...CONSUMED_EVENT_TYPES].sort()).toEqual(incoming.sort());
  for (const group of [emitted, incoming])
    expect(new Set(group).size).toBe(group.length);
});
it("reconciles the machine, directory, person and manifest profiles independently", () => {
  const registry = manifest.mcp.tools.map((x) => x.name);
  const worker = agent.tools.map((x) => x.name);
  const human = person.tools.map((x) => x.name);
  const directory = worker.filter((x) => !DIRECTORY_EXCLUDED_TOOLS.has(x));
  expect(worker.sort()).toEqual([...MCP_TOOL_NAMES].sort());
  expect(registry.filter((x) => !worker.includes(x)).sort()).toEqual([
    "comment_on_task",
    "create_folder",
    "delete_folder",
    "rename_folder",
    "reorder_folders",
  ]);
  expect(worker.filter((x) => !registry.includes(x))).toEqual([]);
  expect(human.filter((x) => !registry.includes(x))).toEqual([]);
  expect([
    registry.length,
    worker.length,
    directory.length,
    human.length,
  ]).toEqual([202, 197, 184, 7]);
  if (process.env.OPERATE_SIMULATION === "1")
    console.log(
      "OPERATE_CONTRACTS",
      JSON.stringify({
        version: 1,
        publish: ADMETOS_EVENT_TYPES,
        subscribe: CONSUMED_EVENT_TYPES,
        registry,
        worker,
        human,
        directory,
      }),
    );
});
it("produces stable sprint events and resolves the workspace tab only for members", async () => {
  const f = await fixture();
  const sprintId = await f.owner.mutation(api.sprints.create, {
    workspaceId: f.workspaceId,
    name: "Delivery",
    startDate: 1,
    endDate: 10000,
  });
  for (const status of ["active", "complete"] as const)
    await f.owner.mutation(api.sprints.update, { sprintId, status });
  const args = { kind: "sprint", id: sprintId };
  expect(await f.owner.query(api.objects.locate, args)).toBe(
    "/dashboard/w/" + f.workspaceId + "?tab=sprints",
  );
  expect(
    await f.t
      .withIdentity({ subject: "visitor" })
      .query(api.objects.locate, args),
  ).toBeNull();
  const events = await f.t.run(async (ctx) =>
    (await ctx.db.query("events").collect()).filter(
      (e) => e.entityId === sprintId,
    ),
  );
  expect(events.map((x) => x.type)).toEqual([
    "sprint.created",
    "sprint.started",
    "sprint.completed",
  ]);
  for (const [i, event] of events.entries()) {
    const env = await buildEnvelope(event, "org_1");
    expect(env).toMatchObject({
      subject: "urn:admetos:operate:sprint:" + sprintId,
      data: {
        schemaVersion: 1,
        sprintId,
        object: { is: "work", state: ["open", "active", "done"][i] },
      },
    });
    expect(await buildEnvelope(event, "org_1")).toEqual(env);
  }
});
it("retains the original task state on retries and removes assignees and deleted titles", async () => {
  const f = await fixture();
  const taskId = f.taskId;
  const status = await f.t.run(async (ctx) => {
    const task = (await ctx.db.get(taskId))!;
    return (
      await ctx.db
        .query("listStatuses")
        .withIndex("by_list", (q) => q.eq("listId", task.listId))
        .collect()
    ).find((x) => x.category === "in_progress")!;
  });
  await f.owner.mutation(api.tasks.update, {
    taskId,
    title: "Private title",
    assigneeClerkIds: ["reviewer"],
    statusId: status._id,
  });
  await f.owner.mutation(api.tasks.remove, { taskId });
  const rows = await f.t.run(async (ctx) =>
    (await ctx.db.query("events").collect()).filter(
      (e) => e.entityId === taskId,
    ),
  );
  for (const type of ["task.assigned", "task.status_changed", "task.deleted"]) {
    const event = rows.findLast((x) => x.type === type)!;
    const env = await buildEnvelope(event, "org_1");
    expect(env).toMatchObject({
      data: {
        schemaVersion: 1,
        taskId,
        object: { state: type === "task.deleted" ? "canceled" : "active" },
      },
    });
    expect(JSON.stringify(env)).not.toMatch(/assigneeIds|reviewer/);
    if (type === "task.deleted")
      expect(JSON.stringify(env)).not.toContain("Private title");
    expect(
      await buildEnvelope(event, "org_1", { task: { category: "complete" } }),
    ).toEqual(env);
  }
});
it("rechecks visibility and the installation between enqueue and delivery", async () => {
  const f = await fixture();
  vi.useFakeTimers();
  vi.stubEnv("ADMETOS_EVENTS_URL", "https://events.test");
  vi.stubEnv("ADMETOS_ISSUER", "https://accounts.test");
  vi.stubEnv("ADMETOS_CLIENT_ID", "fixture");
  vi.stubEnv("ADMETOS_CLIENT_SECRET", "fixture");
  await f.t.run((ctx) =>
    ctx.db.patch(f.workspaceId, { admetosOrgId: "org_1" }),
  );
  const args = { taskId: f.taskId, assigneeClerkIds: ["reviewer"] };
  const outbox = () =>
    f.t.run(async (ctx) =>
      (await ctx.db.query("admetosOutbox").collect()).filter((x) =>
        x.type.endsWith(".assigned"),
      ),
    );
  await f.owner.mutation(api.tasks.update, args);
  const rows = await outbox();
  expect(rows).toHaveLength(1);
  const read = (orgId = "org_1") =>
    f.t.query(internal.admetosBus._event, { eventId: rows[0]!.eventId, orgId });
  expect(await read()).toBeTruthy();
  expect(await read("org_2")).toBeNull();
  await f.t.run((ctx) => ctx.db.patch(f.spaceId, { private: true }));
  expect(await read()).toBeNull();
  await f.owner.mutation(api.tasks.update, {
    taskId: f.taskId,
    assigneeClerkIds: [],
  });
  await f.owner.mutation(api.tasks.update, {
    ...args,
    assigneeClerkIds: ["reviewer"],
  });
  expect(await outbox()).toHaveLength(1);
  expect(
    await f.t.run(async (ctx) =>
      (await ctx.db.query("events").collect()).filter(
        (e) => e.entityId === f.taskId && e.type === "task.assigned",
      ),
    ),
  ).toHaveLength(2);
  await f.t.run((ctx) =>
    ctx.db.patch(f.spaceId, { private: false, archivedAt: Date.now() }),
  );
  expect(await read()).toBeNull();
});
