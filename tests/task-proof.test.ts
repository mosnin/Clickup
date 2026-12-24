import { expect, it, vi } from "vitest";
import { convexTest } from "convex-test";
import { busEventId } from "../convex/_admetosBus";
import schema from "../convex/schema";
import { api, internal } from "../convex/_generated/api";

const modules = import.meta.glob("../convex/**/*.*s");

it("binds a durable successor and current publication to an occurrence", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  const time = Date.UTC(2028, 1, 2, 12);
  vi.setSystemTime(time);
  const org = "org_northline01",
    subject = "usr_lead0001";
  const env = {
    ADMETOS_EVENTS_URL: "https://events.fixture.invalid",
    ADMETOS_ISSUER: "https://accounts.fixture.invalid",
    ADMETOS_CLIENT_ID: "operate",
    ADMETOS_CLIENT_SECRET: "fixture-only",
  };
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
  const envelopes: any[] = [];
  try {
    vi.stubGlobal("fetch", async (input: any, init: any) => {
      const url = String(input);
      if (url.endsWith("/oauth2/token"))
        return Response.json({ access_token: "synthetic", expires_in: 300 });
      if (!url.endsWith("/v1/events"))
        throw Error("unexpected fixture request");
      const batch = JSON.parse(init.body);
      envelopes.push(...batch.events);
      return Response.json(
        { accepted: batch.events.map((e: any) => e.id) },
        { status: 202 },
      );
    });
    const t = convexTest(schema, modules);
    const lead = t.withIdentity({ subject, name: "Lead" });
    const listId = await t.run(async (ctx) => {
      const createdAt = time;
      const workspaceId = await ctx.db.insert("workspaces", {
        name: "Northline",
        slug: "northline",
        ownerClerkId: subject,
        createdAt,
        admetosOrgId: org,
      });
      await ctx.db.insert("memberships", {
        workspaceId,
        userClerkId: subject,
        role: "owner",
        joinedAt: time,
      });
      const space = await ctx.db.insert("spaces", {
        name: "Work",
        parentType: "workspace",
        parentId: workspaceId,
        position: 0,
        createdAt,
      });
      const listId = await ctx.db.insert("lists", {
        name: "Onboarding",
        parentType: "space",
        parentId: space,
        position: 0,
        createdAt,
      });
      await ctx.db.insert("listStatuses", {
        listId,
        name: "Open",
        category: "open",
        color: "#aaa",
        position: 0,
        createdAt,
      });
      await ctx.db.insert("listStatuses", {
        listId,
        name: "Done",
        category: "complete",
        color: "#ddd",
        position: 1,
        createdAt,
      });
      return listId;
    });
    const key = "synthetic-test-only".repeat(3);
    vi.stubEnv("OPERATE_PROOF_KEYS", JSON.stringify({ [org]: key }));
    const taskId = await lead.mutation(api.tasks.create, {
      listId,
      title: "Twin",
      recurrence: "daily",
      dueDate: time,
    });
    const toggle = () => lead.mutation(api.tasks.toggleComplete, { taskId });
    async function receipt() {
      const row = await t.run(async (ctx) => {
        const head = await ctx.db
          .query("taskPublicationHeads")
          .withIndex("by_task", (q) => q.eq("taskId", taskId))
          .unique();
        return (await ctx.db.get(head!.eventId))!;
      });
      return {
        event: await busEventId(row.createdAt, row._id),
        id: taskId,
        state: row.taskState,
      };
    }
    async function current(body: unknown, token = key, scope = org) {
      const res = await t.fetch("/admetos/task-proof", {
        method: "POST",
        headers: { authorization: "Bearer " + token, "x-admetos-org": scope },
        body: JSON.stringify(body),
      });
      return res.status;
    }
    await toggle();
    const first = await receipt();
    expect(first.state).toBe("done");
    expect(await current(first)).toBe(204);
    expect(await current(first, key, "org_other0001")).toBe(404);
    expect(await current(first, "missing")).toBe(404);
    await toggle();
    expect(await current(first)).toBe(404);
    await toggle();
    expect(await current(first)).toBe(404);
    const second = await receipt();
    expect(await current(second)).toBe(204);
    const successor = await t.run(
      async (ctx) => (await ctx.db.get(taskId))!.recurrenceSuccessor!,
    );
    expect(await t.run((ctx) => ctx.db.query("tasks").collect())).toHaveLength(
      2,
    );
    await lead.mutation(api.tasks.remove, { taskId: successor });
    await toggle();
    await toggle();
    expect(await t.run((ctx) => ctx.db.query("tasks").collect())).toHaveLength(
      1,
    );
    const last = await receipt();
    const space = await t.run(
      async (ctx) => (await ctx.db.query("spaces").first())!._id,
    );
    await t.run((ctx) => ctx.db.patch(space, { private: true }));
    expect(await current(last)).toBe(404);
    await t.run((ctx) => ctx.db.patch(space, { private: false }));
    await lead.mutation(api.tasks.remove, { taskId });
    expect(await current(last)).toBe(404);
    expect(await current(await receipt())).toBe(204);
    const rows = await t.run((ctx) => ctx.db.query("events").collect());
    const versions = rows
      .filter((e) => e.taskVersion && e.entityId === taskId)
      .map((e) => e.taskVersion!);
    expect(versions.length).toBeGreaterThan(6);
    expect(versions.every((v, i) => !i || v > versions[i - 1]!)).toBe(true);
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});
