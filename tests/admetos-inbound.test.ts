import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { convexTest } from "convex-test";
import schema from "../convex/schema";
import { api, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import {
  CONSUMED_EVENT_TYPES,
  EVENTS_AGENT_HELD,
  EVENTS_AGENT_RELEASED,
  GOVERN_AGENT_DELETED,
  GOVERN_AGENT_STATUS_CHANGED,
  PODIUM_ACTION_ITEM_CREATED,
  GOVERN_CALL_APPROVAL_REQUESTED,
  GOVERN_CALL_APPROVAL_ESCALATED,
  GOVERN_CALL_APPROVAL_DECIDED,
  GOVERN_CALL_APPROVAL_EXECUTED,
  ACCOUNTS_AGENT_REVOKED,
  ACCOUNTS_INSTALLATION_REMOVED,
  ACCOUNTS_MEMBER_REMOVED,
  ACCOUNTS_MEMBER_ROLE_CHANGED,
  ACCOUNTS_MEMBER_TEAMS_CHANGED,
  ACCOUNTS_TEAM_DELETED,
  ACCOUNTS_TEAM_UPDATED,
  ACCOUNTS_ORGANIZATION_DELETED,
  ACCOUNTS_PERSON_ERASED,
  ACCOUNTS_SIGNING_KEY_RETIRED,
  FORMER_MEMBER,
  admetosConsumerConfig,
  checkSignature,
  openSecret,
  sealSecret,
  secretAad,
  signWebhook,
} from "../convex/_admetosInbound";
import { buildEnvelope } from "../convex/_admetosBus";
import manifest from "../public/.well-known/admetos-app.json";

// Operate consuming Govern's agent events from the Admetos event bus,
// offline: deliveries are signed here exactly as the bus signs them
// (apps/events/src/queue.ts + @admetos/sdk signWebhook) and posted to the
// real Convex HTTP route.

const modules = import.meta.glob("../convex/**/*.*s");

const KEY_B64 = btoa(String.fromCharCode(...new Uint8Array(32).fill(7)));
const KEY = new Uint8Array(32).fill(7);
const ENV = {
  ADMETOS_EVENTS_URL: "https://events.test",
  ADMETOS_ISSUER: "https://accounts.test",
  ADMETOS_CLIENT_ID: "operate-web",
  ADMETOS_CLIENT_SECRET: "test-secret",
  ADMETOS_WEBHOOK_SECRET_KEY: KEY_B64,
  ADMETOS_EVENTS_WEBHOOK_URL: "https://operate.convex.site/admetos/events",
};
const saved: Record<string, string | undefined> = {};
for (const k of Object.keys(ENV)) saved[k] = process.env[k];
function setEnv() {
  Object.assign(process.env, ENV);
}
afterAll(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

const ORG = "org_acme0001";
const OTHER_ORG = "org_other001";
const AGENT_ID = "agt_research01";
const SECRET = "whsec_test_status";

let t: ReturnType<typeof convexTest>;
let eventCounter = 0;

beforeEach(() => {
  setEnv();
  t = convexTest(schema, modules);
});
afterEach(() => vi.unstubAllGlobals());

async function seedWorkspace(orgId: string): Promise<Id<"workspaces">> {
  return await t.run(async (ctx) =>
    ctx.db.insert("workspaces", {
      name: orgId,
      slug: orgId,
      ownerClerkId: "usr_owner001",
      createdAt: Date.now(),
      admetosOrgId: orgId,
    }),
  );
}

async function seedAgent(
  workspaceId: Id<"workspaces">,
  admetosAgentId = AGENT_ID,
): Promise<Id<"agents">> {
  return await t.run(async (ctx) =>
    ctx.db.insert("agents", {
      name: "research-bot",
      parentType: "workspace",
      parentId: workspaceId,
      status: "active",
      role: "member",
      admetosAgentId,
      createdByClerkId: `admetos-agent:${admetosAgentId}`,
      createdAt: Date.now(),
    }),
  );
}

async function seedSubscription(orgId: string, secret = SECRET, id = "sub_status01") {
  const sealed = await sealSecret(KEY, secret, secretAad(orgId, id));
  await t.run(async (ctx) =>
    ctx.db.insert("admetosSubscriptions", {
      orgId,
      subscriptionId: id,
      filter: GOVERN_AGENT_STATUS_CHANGED,
      endpoint: ENV.ADMETOS_EVENTS_WEBHOOK_URL,
      sealedSecret: sealed,
      createdAt: Date.now(),
    }),
  );
}

function envelope(
  type: string,
  data: Record<string, unknown>,
  orgid = ORG,
  id = `01JTEST${String(++eventCounter).padStart(19, "0")}`,
) {
  return {
    specversion: "1.0",
    id,
    source: "adm://govern",
    type,
    time: new Date().toISOString(),
    subject: typeof data.agentId === "string" ? data.agentId : undefined,
    datacontenttype: "application/json",
    data,
    orgid,
    actortype: "system",
    actorid: "govern",
  };
}

async function deliver(
  body: unknown,
  opts: { secret?: string; at?: number; header?: string | null } = {},
) {
  const raw = JSON.stringify(body);
  const header =
    opts.header === undefined
      ? await signWebhook(opts.secret ?? SECRET, raw, opts.at)
      : opts.header;
  return await t.fetch("/admetos/events", {
    method: "POST",
    headers: {
      "content-type": "application/cloudevents+json",
      ...(header ? { "admetos-signature": header } : {}),
    },
    body: raw,
  });
}

const suspended = (agentId = AGENT_ID) =>
  envelope(GOVERN_AGENT_STATUS_CHANGED, {
    agentId,
    name: "research-bot",
    status: "paused",
    previousStatus: "active",
    workspaceId: "gov-ws",
  });

async function agent(id: Id<"agents">) {
  return await t.run(async (ctx) => ctx.db.get(id));
}

async function events(type: string) {
  return await t.run(async (ctx) =>
    (await ctx.db.query("events").collect()).filter((e) => e.type === type),
  );
}

describe("signatures", () => {
  it("accepts the bus's signature and refuses stale, wrong or malformed ones", async () => {
    const now = 1_800_000_000;
    const header = await signWebhook(SECRET, "body", now);
    expect(await checkSignature([SECRET], "body", header, now)).toBe("ok");
    expect(await checkSignature(["other", SECRET], "body", header, now)).toBe("ok");
    expect(await checkSignature([SECRET], "body", header, now + 301)).toBe("stale");
    expect(await checkSignature([SECRET], "body", header, now - 301)).toBe("stale");
    expect(await checkSignature(["nope"], "body", header, now)).toBe("bad");
    expect(await checkSignature([SECRET], "tampered", header, now)).toBe("bad");
    expect(await checkSignature([SECRET], "body", null, now)).toBe("missing");
    expect(await checkSignature([SECRET], "body", "t=x,v1=zz", now)).toBe("malformed");
  });

  it("seals secrets bound to their org and subscription", async () => {
    const sealed = await sealSecret(KEY, "whsec_x", secretAad(ORG, "sub_1"));
    expect(sealed.startsWith("v1:")).toBe(true);
    expect(await openSecret(KEY, sealed, secretAad(ORG, "sub_1"))).toBe("whsec_x");
    expect(await openSecret(KEY, sealed, secretAad(OTHER_ORG, "sub_1"))).toBeNull();
    expect(await openSecret(new Uint8Array(32), sealed, secretAad(ORG, "sub_1"))).toBeNull();
  });

  it("is off without the sealing key", () => {
    expect(admetosConsumerConfig({ ...ENV, ADMETOS_WEBHOOK_SECRET_KEY: undefined })).toBeNull();
    expect(admetosConsumerConfig({ ...ENV, ADMETOS_WEBHOOK_SECRET_KEY: btoa("short") })).toBeNull();
    expect(admetosConsumerConfig({ ...ENV, ADMETOS_EVENTS_URL: undefined })).toBeNull();
    expect(admetosConsumerConfig(ENV)).not.toBeNull();
  });
});

describe("POST /admetos/events", () => {
  it("answers 404 and touches nothing when not configured", async () => {
    delete process.env.ADMETOS_WEBHOOK_SECRET_KEY;
    const ws = await seedWorkspace(ORG);
    const a = await seedAgent(ws);
    await seedSubscription(ORG);
    const res = await deliver(suspended());
    expect(res.status).toBe(404);
    expect((await agent(a))!.status).toBe("active");
  });

  it("a valid suspension pauses the matching agent and records an event", async () => {
    const ws = await seedWorkspace(ORG);
    const a = await seedAgent(ws);
    const bystander = await seedAgent(ws, "agt_bystander1");
    await seedSubscription(ORG);

    const res = await deliver(suspended());
    expect(res.status).toBe(204);
    expect((await agent(a))!.status).toBe("paused");
    expect((await agent(bystander))!.status).toBe("active");
    const paused = await events("agent.paused");
    expect(paused).toHaveLength(1);
    expect(paused[0]).toMatchObject({
      scopeId: ws,
      actorType: "system",
      actorId: "admetos",
      entityId: a,
    });
  });

  it("refuses a bad, stale, missing or foreign signature and changes nothing", async () => {
    const ws = await seedWorkspace(ORG);
    const a = await seedAgent(ws);
    await seedSubscription(ORG);

    expect((await deliver(suspended(), { secret: "whsec_wrong" })).status).toBe(401);
    expect(
      (await deliver(suspended(), { at: Math.floor(Date.now() / 1000) - 600 })).status,
    ).toBe(401);
    expect((await deliver(suspended(), { header: null })).status).toBe(401);

    // Signed with another org's real secret, but naming this org.
    await seedWorkspace(OTHER_ORG);
    await seedSubscription(OTHER_ORG, "whsec_other", "sub_other01");
    expect((await deliver(suspended(), { secret: "whsec_other" })).status).toBe(401);

    expect((await agent(a))!.status).toBe("active");
    expect(await t.run(async (ctx) => ctx.db.query("admetosInboundEvents").collect())).toHaveLength(0);
  });

  it("a redelivery of the same event is a no-op", async () => {
    const ws = await seedWorkspace(ORG);
    const a = await seedAgent(ws);
    await seedSubscription(ORG);
    const e = suspended();

    expect((await deliver(e)).status).toBe(204);
    // A person resumes it; the bus redelivers the same event.
    await t.run(async (ctx) => ctx.db.patch(a, { status: "active" }));
    expect((await deliver(e)).status).toBe(204);
    expect((await agent(a))!.status).toBe("active");
    expect(await events("agent.paused")).toHaveLength(1);
  });

  it("another org's event touches nothing in this workspace", async () => {
    const ws = await seedWorkspace(ORG);
    const a = await seedAgent(ws);
    await seedWorkspace(OTHER_ORG);
    await seedSubscription(OTHER_ORG, "whsec_other", "sub_other01");

    const res = await deliver(
      envelope(
        GOVERN_AGENT_STATUS_CHANGED,
        { agentId: AGENT_ID, status: "revoked", previousStatus: "active" },
        OTHER_ORG,
      ),
      { secret: "whsec_other" },
    );
    expect(res.status).toBe(204);
    expect((await agent(a))!.status).toBe("active");
  });

  it("acknowledges and ignores unknown types, DIDs and reactivation", async () => {
    const ws = await seedWorkspace(ORG);
    const a = await seedAgent(ws);
    await seedSubscription(ORG);

    expect(
      (await deliver(envelope("com.admetos.govern.approval.decided", { agentId: AGENT_ID, status: "rejected" }))).status,
    ).toBe(204);
    expect(
      (await deliver(envelope(GOVERN_AGENT_STATUS_CHANGED, { agentId: "did:web:x:agents:1", status: "suspended" }))).status,
    ).toBe(204);
    expect((await agent(a))!.status).toBe("active");

    // Paused here; Govern reactivating it does not resume it.
    await t.run(async (ctx) => ctx.db.patch(a, { status: "paused" }));
    expect(
      (await deliver(envelope(GOVERN_AGENT_STATUS_CHANGED, { agentId: AGENT_ID, status: "active", previousStatus: "paused" }))).status,
    ).toBe(204);
    expect((await agent(a))!.status).toBe("paused");
  });

  it("deletion pauses the agent, revokes its token rows and blocks re-provisioning", async () => {
    const ws = await seedWorkspace(ORG);
    const a = await seedAgent(ws);
    await seedSubscription(ORG);
    await t.run(async (ctx) => {
      for (const h of ["a".repeat(64), "b".repeat(64)]) {
        await ctx.db.insert("admetosAgentTokens", {
          tokenHash: h,
          agentId: a,
          scopes: ["context:read"],
          expiresAt: Date.now() + 60_000,
          createdAt: Date.now(),
        });
      }
    });

    const res = await deliver(envelope(GOVERN_AGENT_DELETED, { agentId: AGENT_ID, name: "research-bot" }));
    expect(res.status).toBe(204);
    expect((await agent(a))!.status).toBe("paused");
    expect(await t.run(async (ctx) => ctx.db.query("admetosAgentTokens").collect())).toHaveLength(0);
    const blocks = await t.run(async (ctx) => ctx.db.query("admetosAgentBlocks").collect());
    expect(blocks).toMatchObject([
      { workspaceId: ws, admetosAgentId: AGENT_ID, reason: "govern_deleted" },
    ]);
  });
});

describe("subscription registration", () => {
  type Call = { method: string; url: string; body?: string; auth?: string };

  function busStub(existing: { id: string; filter: string; endpoint: string }[] = []) {
    const calls: Call[] = [];
    let n = 0;
    const listed = [...existing];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        const headers = new Headers(init?.headers);
        calls.push({ method, url, body: init?.body as string | undefined, auth: headers.get("authorization") ?? undefined });
        if (url === `${ENV.ADMETOS_ISSUER}/oauth2/token`) {
          return Response.json({ access_token: "machine-token", expires_in: 300 });
        }
        if (url === `${ENV.ADMETOS_EVENTS_URL}/v1/subscriptions` && method === "GET") {
          return Response.json({ subscriptions: listed });
        }
        if (url === `${ENV.ADMETOS_EVENTS_URL}/v1/subscriptions` && method === "POST") {
          const b = JSON.parse(String(init!.body)) as { filter: string; endpoint: string };
          const id = `sub_new${++n}`;
          listed.push({ id, ...b });
          return Response.json({ id, ...b, secret: `whsec_${id}`, createdAt: 1 }, { status: 201 });
        }
        if (method === "DELETE") return new Response(null, { status: 204 });
        throw new Error(`unexpected ${method} ${url}`);
      }),
    );
    return calls;
  }

  it("creates one subscription per consumed type, with an events:subscribe machine token", async () => {
    const calls = busStub();
    const r = await t.action(internal.admetosSubscriptions.ensure, { orgId: ORG });
    expect(r).toMatchObject({
      ok: true,
      created: CONSUMED_EVENT_TYPES.map((_, i) => `sub_new${i + 1}`),
    });

    // An agent.paused publish an earlier test scheduled can still be in
    // flight (agent events reach the bus since ADR 0055): find this run's token.
    const token = calls.find(
      (c) => c.url.endsWith("/oauth2/token") && new URLSearchParams(c.body).get("scope") !== "events:publish",
    )!;
    const form = new URLSearchParams(token.body);
    expect(form.get("grant_type")).toBe("client_credentials");
    expect(form.get("org")).toBe(ORG);
    expect(form.get("resource")).toBe("urn:admetos:events");
    expect(form.get("scope")).toBe("events:subscribe");

    const posts = calls.filter((c) => c.method === "POST" && c.url.endsWith("/v1/subscriptions"));
    expect(posts.map((p) => JSON.parse(p.body!))).toEqual(
      CONSUMED_EVENT_TYPES.map((filter) => ({ filter, endpoint: ENV.ADMETOS_EVENTS_WEBHOOK_URL })),
    );
    expect(posts[0].auth).toBe("Bearer machine-token");

    const rows = await t.run(async (ctx) => ctx.db.query("admetosSubscriptions").collect());
    expect(rows).toHaveLength(CONSUMED_EVENT_TYPES.length);
    for (const row of rows) {
      expect(row.sealedSecret).not.toContain("whsec_");
      expect(await openSecret(KEY, row.sealedSecret, secretAad(ORG, row.subscriptionId))).toBe(
        `whsec_${row.subscriptionId}`,
      );
    }
  });

  it("is idempotent, and replaces a subscription whose secret it does not hold", async () => {
    busStub();
    await t.action(internal.admetosSubscriptions.ensure, { orgId: ORG });
    const again = await t.action(internal.admetosSubscriptions.ensure, { orgId: ORG });
    expect(again).toMatchObject({ ok: true, created: [], removed: [] });

    const orphan = { id: "sub_orphan", filter: GOVERN_AGENT_DELETED, endpoint: ENV.ADMETOS_EVENTS_WEBHOOK_URL };
    const calls = busStub([orphan]);
    const r = await t.action(internal.admetosSubscriptions.ensure, { orgId: ORG });
    expect(r).toMatchObject({ ok: true, removed: expect.arrayContaining(["sub_orphan"]) });
    expect(calls.some((c) => c.method === "DELETE" && c.url.endsWith("/sub_orphan"))).toBe(true);
  });

  it("reports an installation refusal and creates nothing", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ error: "invalid_grant" }, { status: 400 })),
    );
    const r = await t.action(internal.admetosSubscriptions.ensure, { orgId: "org_notinstl" });
    expect(r).toMatchObject({ ok: false });
    expect(await t.run(async (ctx) => ctx.db.query("admetosSubscriptions").collect())).toHaveLength(0);
  });

  it("end to end: a delivery signed with the registered secret pauses the agent", async () => {
    busStub();
    await t.action(internal.admetosSubscriptions.ensure, { orgId: ORG });
    vi.unstubAllGlobals();
    const ws = await seedWorkspace(ORG);
    const a = await seedAgent(ws);
    const res = await deliver(suspended(), { secret: "whsec_sub_new1" });
    expect(res.status).toBe(204);
    expect((await agent(a))!.status).toBe("paused");
  });
});

describe("Podium action items", () => {
  const ITEM_URN = "urn:admetos:podium:action_item:ai_0001";
  const CALL_URN = "urn:admetos:podium:call:call_0001";

  function actionItemEvent(
    over: { orgid?: string; id?: string; subject?: string; object?: unknown; links?: unknown } = {},
  ) {
    const e = envelope(
      PODIUM_ACTION_ITEM_CREATED,
      {
        object: over.object ?? {
          is: "work",
          title: "Send Acme the revised deck",
          state: "open",
          due: "2026-12-11T17:00:00.000Z",
          assignee: { urn: "urn:admetos:podium:person:p_ada", is: "person", title: "Ada" },
        },
        links: over.links ?? [
          { rel: "from", urn: CALL_URN, is: "meeting", title: "Weekly with Acme" },
        ],
      },
      over.orgid ?? ORG,
      over.id,
    );
    return { ...e, source: "adm://podium", actorid: "podium", subject: over.subject ?? ITEM_URN };
  }

  async function tasksIn(workspaceId: Id<"workspaces">) {
    return await t.run(async (ctx) => {
      const out = [];
      for (const task of await ctx.db.query("tasks").collect()) {
        const list = await ctx.db.get(task.listId);
        const space = list && list.parentType === "space"
          ? await ctx.db.get(list.parentId as Id<"spaces">)
          : null;
        if (space?.parentId === workspaceId) out.push({ task, list: list!, space: space! });
      }
      return out;
    });
  }

  it("becomes a task in the workspace's Inbox, made by Podium, linked back to the call", async () => {
    const ws = await seedWorkspace(ORG);
    await seedSubscription(ORG);
    const res = await deliver(actionItemEvent());
    expect(res.status).toBe(204);

    const made = await tasksIn(ws);
    expect(made).toHaveLength(1);
    const { task, list, space } = made[0];
    expect(list.name).toBe("Inbox");
    expect(space.name).toBe("HQ");
    expect(task).toMatchObject({
      title: "Send Acme the revised deck",
      dueDate: Date.UTC(2026, 11, 11, 17),
      createdByClerkId: "podium",
      sourceUrn: ITEM_URN,
      assigneeClerkIds: [],
      description: `From the Podium call "Weekly with Acme": https://accounts.admetos.org/l/${CALL_URN}`,
    });
    const status = await t.run(async (ctx) => ctx.db.get(task.statusId));
    expect(status?.category).toBe("open");

    // Operate's own task.created, as the bus would publish it: the task,
    // from the action item, from the call. The call's title stays home.
    const created = await events("task.created");
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({ actorType: "system", actorId: "podium" });
    const found = await t.query(internal.admetosBus._event, { eventId: created[0]._id });
    const out = await buildEnvelope(found!.event, ORG, found!.facts);
    expect(out?.subject).toBe(`urn:admetos:operate:task:${task._id}`);
    expect(out?.data?.object).toEqual({
      is: "work",
      title: "Send Acme the revised deck",
      state: "open",
      due: "2026-12-11T17:00:00.000Z",
    });
    expect(out?.data?.links).toEqual([
      { rel: "from", urn: ITEM_URN, is: "work", title: "Send Acme the revised deck" },
      { rel: "from", urn: CALL_URN, is: "meeting" },
    ]);
    expect(JSON.stringify(out)).not.toContain("Weekly with Acme");
    expect(JSON.stringify(out)).not.toContain("Ada");
  });

  it("files into an existing shared space and Inbox list, never a private one", async () => {
    const ws = await seedWorkspace(ORG);
    await seedSubscription(ORG);
    const inbox = await t.run(async (ctx) => {
      await ctx.db.insert("spaces", {
        name: "Secret",
        parentType: "workspace",
        parentId: ws,
        position: 0,
        private: true,
        createdAt: 0,
      });
      const shared = await ctx.db.insert("spaces", {
        name: "Team",
        parentType: "workspace",
        parentId: ws,
        position: 1,
        createdAt: 0,
      });
      return await ctx.db.insert("lists", {
        name: "Inbox",
        parentType: "space",
        parentId: shared,
        position: 3,
        createdAt: 0,
      });
    });
    await t.run(async (ctx) => {
      const { seedDefaultStatuses } = await import("../convex/listStatuses");
      await seedDefaultStatuses(ctx, inbox);
    });
    await deliver(actionItemEvent());
    const made = await tasksIn(ws);
    expect(made).toHaveLength(1);
    expect(made[0].list._id).toBe(inbox);
    const spaces = await t.run(async (ctx) => ctx.db.query("spaces").collect());
    expect(spaces.map((s) => s.name).sort()).toEqual(["Secret", "Team"]);
  });

  it("one action item is one task, whether the bus redelivers or Podium republishes", async () => {
    const ws = await seedWorkspace(ORG);
    await seedSubscription(ORG);
    const e = actionItemEvent();
    expect((await deliver(e)).status).toBe(204);
    expect((await deliver(e)).status).toBe(204);
    // Same item, a new event id: the source urn catches it.
    expect((await deliver(actionItemEvent())).status).toBe(204);
    expect(await tasksIn(ws)).toHaveLength(1);
    const lists = await t.run(async (ctx) => ctx.db.query("lists").collect());
    expect(lists.filter((l) => l.name === "Inbox")).toHaveLength(1);
  });

  it("each org's item lands only in that org's workspace", async () => {
    const ws = await seedWorkspace(ORG);
    const other = await seedWorkspace(OTHER_ORG);
    await seedSubscription(ORG);
    await seedSubscription(OTHER_ORG, "whsec_other", "sub_other01");

    await deliver(actionItemEvent({ orgid: OTHER_ORG }), { secret: "whsec_other" });
    expect(await tasksIn(ws)).toHaveLength(0);
    expect(await tasksIn(other)).toHaveLength(1);

    // The same urn in this org is this org's own task, not a duplicate.
    await deliver(actionItemEvent());
    expect(await tasksIn(ws)).toHaveLength(1);
    expect(await tasksIn(other)).toHaveLength(1);
  });

  it("refuses an unsigned or foreign-signed item and makes nothing", async () => {
    const ws = await seedWorkspace(ORG);
    await seedSubscription(ORG);
    expect((await deliver(actionItemEvent(), { secret: "whsec_wrong" })).status).toBe(401);
    expect((await deliver(actionItemEvent(), { header: null })).status).toBe(401);
    expect(await tasksIn(ws)).toHaveLength(0);
  });

  it("acknowledges and ignores what is not an action item it can trust", async () => {
    const ws = await seedWorkspace(ORG);
    await seedSubscription(ORG);
    const odd = [
      actionItemEvent({ subject: "urn:admetos:podium:call:call_0001" }),
      actionItemEvent({ subject: "urn:admetos:scalar:action_item:x" }),
      actionItemEvent({ subject: "ai_0001" }),
      actionItemEvent({ object: { is: "work", title: "  ", state: "open" } }),
      actionItemEvent({ object: { is: "document", title: "Notes" } }),
    ];
    for (const e of odd) expect((await deliver(e)).status).toBe(204);
    expect(await tasksIn(ws)).toHaveLength(0);
  });

  it("without a call link, links back to the action item itself", async () => {
    const ws = await seedWorkspace(ORG);
    await seedSubscription(ORG);
    await deliver(actionItemEvent({ links: [] }));
    const [{ task }] = await tasksIn(ws);
    expect(task.description).toBe(
      `From Podium: https://accounts.admetos.org/l/${ITEM_URN}`,
    );
    expect(task.sourceLinks).toEqual([
      { rel: "from", urn: ITEM_URN, is: "work", title: "Send Acme the revised deck" },
    ]);
  });
});

describe("Govern tool calls held for approval (Admetos ADR 0026)", () => {
  const HANDLE = "apr_00000000000000000000000001";
  const CALL_URN = `urn:admetos:govern:call_approval:${HANDLE}`;
  const ADA = "usr_ada000001";
  const BOB = "usr_bob000001";

  function heldCall(over: { approvalsRequired?: unknown; subject?: string; object?: unknown } = {}) {
    const e = envelope(GOVERN_CALL_APPROVAL_REQUESTED, {
      handle: HANDLE,
      app: "warehouse",
      tool: "drop_table",
      effect: "destructive",
      argumentsHash: `sha256:${"a".repeat(64)}`,
      requester: { kind: "agent", id: "agt_builder01" },
      approvalsRequired: "approvalsRequired" in over ? over.approvalsRequired : 2,
      expiresAt: "2026-12-08T10:00:00.000Z",
      object: over.object ?? {
        is: "work",
        title: "Approve drop_table in warehouse",
        state: "open",
        due: "2026-12-08T10:00:00.000Z",
      },
    });
    return { ...e, subject: over.subject ?? CALL_URN };
  }

  async function heldTask() {
    return await t.run(async (ctx) =>
      (await ctx.db.query("tasks").collect()).find((x) => x.sourceUrn === CALL_URN) ?? null,
    );
  }

  async function seedPeople(ws: Id<"workspaces">) {
    await t.run(async (ctx) => {
      for (const id of [ADA, BOB]) {
        await ctx.db.insert("users", { clerkId: id, email: `${id}@example.com`, name: id });
        await ctx.db.insert("memberships", { workspaceId: ws, userClerkId: id, role: "member", joinedAt: Date.now() });
      }
    });
  }

  it("becomes an Inbox task that waits on two people, and each approval goes out as a vote", async () => {
    const ws = await seedWorkspace(ORG);
    await seedSubscription(ORG);
    await seedPeople(ws);
    expect((await deliver(heldCall())).status).toBe(204);
    // Redelivered under another id: still one task.
    expect((await deliver({ ...heldCall(), id: "01JTESTREPUBLISHED000000000" })).status).toBe(204);

    const task = (await heldTask())!;
    expect(task).toMatchObject({
      title: "Approve drop_table in warehouse",
      requiresApproval: true,
      approvalsRequired: 2,
      createdByClerkId: "govern",
      dueDate: Date.UTC(2026, 11, 8, 10),
      sourceLinks: [{ rel: "from", urn: CALL_URN, is: "work", title: "Approve drop_table in warehouse" }],
    });
    expect(task.description).toContain(`https://accounts.admetos.org/l/${CALL_URN}`);
    expect(task.description).not.toContain("sha256");
    expect(await t.run(async (ctx) => (await ctx.db.query("tasks").collect()).length)).toBe(1);

    const ada = t.withIdentity({ subject: ADA });
    const bob = t.withIdentity({ subject: BOB });
    const done = await t.run(async (ctx) =>
      (await ctx.db.query("listStatuses").collect()).find(
        (st) => st.listId === task.listId && st.category === "complete",
      )!._id,
    );

    await ada.mutation(api.tasks.approve, { taskId: task._id });
    await ada.mutation(api.tasks.approve, { taskId: task._id });
    expect((await heldTask())!.approvedAt).toBeUndefined();
    // One person finishing it cannot stand in for two.
    await expect(ada.mutation(api.tasks.update, { taskId: task._id, statusId: done })).rejects.toThrow(/2 people/);
    await bob.mutation(api.tasks.approve, { taskId: task._id });
    expect((await heldTask())!).toMatchObject({ approverIds: [ADA, BOB], approvedByClerkId: BOB });

    // One task.approved per person, each as Govern reads it: a person, and
    // exactly one link from the held call.
    const approved = await events("task.approved");
    expect(approved.map((e) => e.actorId)).toEqual([ADA, BOB]);
    for (const row of approved) {
      const found = await t.query(internal.admetosBus._event, { eventId: row._id });
      const out = await buildEnvelope(found!.event, ORG, found!.facts);
      expect(out).toMatchObject({
        type: "com.admetos.operate.task.approved",
        subject: `urn:admetos:operate:task:${task._id}`,
        data: { actor: { type: "user", id: row.actorId }, object: { is: "work", state: "open" } },
      });
      expect((out!.data!.links as Array<{ rel: string; urn: string }>).filter((l) => l.urn === CALL_URN)).toEqual([
        { rel: "from", urn: CALL_URN, is: "work", title: "Approve drop_table in warehouse" },
      ]);
    }
  });

  it("closing it is a refusal, not an approval", async () => {
    const ws = await seedWorkspace(ORG);
    await seedSubscription(ORG);
    await seedPeople(ws);
    await deliver(heldCall({ approvalsRequired: 1 }));
    const task = (await heldTask())!;
    expect(task.approvalsRequired).toBeUndefined();
    const closed = await t.run(async (ctx) =>
      (await ctx.db.query("listStatuses").collect()).find(
        (st) => st.listId === task.listId && st.category === "closed",
      )!._id,
    );
    await t.withIdentity({ subject: ADA }).mutation(api.tasks.update, { taskId: task._id, statusId: closed });
    expect((await heldTask())!.approvedAt).toBeUndefined();
    const [completed] = await events("task.completed");
    const found = await t.query(internal.admetosBus._event, { eventId: completed._id });
    const out = await buildEnvelope(found!.event, ORG, found!.facts);
    expect(out?.data?.object).toMatchObject({ state: "canceled" });
  });

  // Govern's decided and executed events, shaped as agentid's bus.ts
  // builds them: subject the call approval's URN, the handle and the step in
  // data, never the arguments.
  function settled(
    type: typeof GOVERN_CALL_APPROVAL_DECIDED | typeof GOVERN_CALL_APPROVAL_EXECUTED,
    value: string,
    over: { orgid?: string; subject?: string; handle?: string } = {},
  ) {
    const step = type === GOVERN_CALL_APPROVAL_DECIDED ? { status: value } : { outcome: value };
    const subject = over.subject ?? CALL_URN;
    return {
      ...envelope(
        type,
        {
          handle: over.handle ?? HANDLE,
          app: "warehouse",
          tool: "drop_table",
          workspaceId: "gov-ws",
          ...step,
          object: { is: "work", title: "Approve drop_table in warehouse", state: "canceled" },
        },
        over.orgid ?? ORG,
      ),
      subject,
    };
  }
  const decided = (status: string, over?: Parameters<typeof settled>[2]) =>
    settled(GOVERN_CALL_APPROVAL_DECIDED, status, over);
  const executed = (outcome: string, over?: Parameters<typeof settled>[2]) =>
    settled(GOVERN_CALL_APPROVAL_EXECUTED, outcome, over);

  async function categoryOf(taskId: Id<"tasks">) {
    return await t.run(async (ctx) => {
      const task = await ctx.db.get(taskId);
      return (await ctx.db.get(task!.statusId))!.category;
    });
  }

  async function setup(approvalsRequired = 2) {
    const ws = await seedWorkspace(ORG);
    await seedSubscription(ORG);
    await seedPeople(ws);
    await deliver(heldCall({ approvalsRequired }));
    return { ws, task: (await heldTask())! };
  }

  for (const status of ["denied", "expired"] as const) {
    it(`${status}: closes the task as Govern, says so, and refuses a later approval`, async () => {
      const { task } = await setup();
      const ada = t.withIdentity({ subject: ADA });
      await ada.mutation(api.tasks.approve, { taskId: task._id });

      expect((await deliver(decided(status))).status).toBe(204);
      const after = (await heldTask())!;
      expect(after.callApproval).toBe(status);
      expect(after.approvedAt).toBeUndefined();
      expect(await categoryOf(task._id)).toBe("closed");

      const [completed] = await events("task.completed");
      expect(completed.actorId).toBe("govern");
      const found = await t.query(internal.admetosBus._event, { eventId: completed._id });
      const out = await buildEnvelope(found!.event, ORG, found!.facts);
      expect(out?.data).toMatchObject({ actor: { type: "system", id: "govern" }, object: { state: "canceled" } });
      // Ada's vote, and nothing more.
      expect((await events("task.approved")).map((e) => e.actorId)).toEqual([ADA]);

      const bob = t.withIdentity({ subject: BOB });
      await expect(bob.mutation(api.tasks.approve, { taskId: task._id })).rejects.toThrow(
        status === "denied" ? /was denied/ : /expired/,
      );
      // Reopened and finished by hand, it still cannot pass for an approval.
      const statuses = await t.run(async (ctx) =>
        (await ctx.db.query("listStatuses").collect()).filter((st) => st.listId === task.listId),
      );
      const open = statuses.find((st) => st.category === "open")!._id;
      const done = statuses.find((st) => st.category === "complete")!._id;
      await bob.mutation(api.tasks.update, { taskId: task._id, statusId: open });
      await expect(bob.mutation(api.tasks.update, { taskId: task._id, statusId: done })).rejects.toThrow(
        /can no longer run/,
      );
      expect(await events("task.approved")).toHaveLength(1);
      // And nobody is asked about it any more.
      expect(await bob.query(api.tasks.pendingApprovals, {})).toEqual([]);
    });
  }

  it("approved elsewhere: completes the open task as Govern, with no new votes", async () => {
    const { task } = await setup();
    const ada = t.withIdentity({ subject: ADA });
    expect(await ada.query(api.tasks.pendingApprovals, {})).toHaveLength(1);

    expect((await deliver(decided("approved"))).status).toBe(204);
    const after = (await heldTask())!;
    expect(after.callApproval).toBe("approved");
    expect(after.approvedAt).toBeTypeOf("number");
    expect(after.approverIds).toBeUndefined();
    expect(await categoryOf(task._id)).toBe("complete");
    expect(await events("task.approved")).toEqual([]);
    const [completed] = await events("task.completed");
    expect(completed.actorId).toBe("govern");
    expect(await ada.query(api.tasks.pendingApprovals, {})).toEqual([]);
    await expect(ada.mutation(api.tasks.approve, { taskId: task._id })).rejects.toThrow(/already approved/);
    // Reopening it does not take Govern's decision back: it can be finished again.
    const statuses = await t.run(async (ctx) =>
      (await ctx.db.query("listStatuses").collect()).filter((st) => st.listId === task.listId),
    );
    await ada.mutation(api.tasks.update, { taskId: task._id, statusId: statuses.find((st) => st.category === "open")!._id });
    expect((await heldTask())!.approvedAt).toBeTypeOf("number");
    await ada.mutation(api.tasks.update, { taskId: task._id, statusId: statuses.find((st) => st.category === "complete")!._id });
    expect(await categoryOf(task._id)).toBe("complete");
    expect(await events("task.approved")).toEqual([]);
  });

  it("records each run outcome where the approval state is", async () => {
    for (const outcome of ["executed", "failed", "refused"] as const) {
      t = convexTest(schema, modules);
      await setup(1);
      await deliver(decided("approved"));
      expect((await deliver(executed(outcome))).status).toBe(204);
      expect((await heldTask())!.callApproval).toBe(outcome);
      // A late decision never walks the outcome back.
      await deliver(decided("approved"));
      expect((await heldTask())!.callApproval).toBe(outcome);
      expect(await events("task.completed")).toHaveLength(1);
    }
  });

  it("executed before decided ends where decided before executed does", async () => {
    const { task } = await setup();
    await deliver(executed("executed"));
    await deliver(decided("approved"));
    const after = (await heldTask())!;
    expect(after.callApproval).toBe("executed");
    expect(after.approvedAt).toBeTypeOf("number");
    expect(await categoryOf(task._id)).toBe("complete");
    expect(await events("task.completed")).toHaveLength(1);
    expect(await events("task.approved")).toEqual([]);
  });

  it("a redelivery, under the same id or a new one, changes nothing more", async () => {
    const { task } = await setup();
    const e = decided("expired");
    await deliver(e);
    const first = (await heldTask())!;
    expect((await deliver(e)).status).toBe(204);
    expect((await deliver({ ...decided("expired"), id: "01JTESTREDELIVERED00000000" })).status).toBe(204);
    expect((await heldTask())!).toEqual(first);
    expect(await categoryOf(task._id)).toBe("closed");
    expect(await events("task.completed")).toHaveLength(1);
  });

  it("another org's decision, a handle with no task, or a bad signature changes nothing", async () => {
    await setup();
    const other = await seedWorkspace(OTHER_ORG);
    await seedSubscription(OTHER_ORG);
    // The other org holds a task from the same call URN (it should not, but
    // nothing may cross between workspaces even if it did).
    const before = (await heldTask())!;
    const OTHER_HANDLE = "apr_00000000000000000000000009";
    for (const e of [
      decided("denied", { orgid: OTHER_ORG }),
      decided("denied", { subject: `urn:admetos:govern:call_approval:${OTHER_HANDLE}`, handle: OTHER_HANDLE }),
      decided("denied", { handle: OTHER_HANDLE }),
      decided("denied", { subject: "urn:admetos:podium:call_approval:" + HANDLE }),
      decided("maybe"),
      executed("approved"),
    ]) {
      expect((await deliver(e)).status).toBe(204);
    }
    expect((await deliver(decided("denied"), { secret: "whsec_wrong" })).status).toBe(401);
    expect((await heldTask())!).toEqual(before);
    expect(await events("task.completed")).toEqual([]);
    expect(other).toBeDefined();
  });

  it("closes nothing in another workspace that took the same call", async () => {
    await setup();
    const otherWs = await seedWorkspace(OTHER_ORG);
    await seedSubscription(OTHER_ORG);
    await deliver({ ...heldCall(), orgid: OTHER_ORG, id: "01JTESTOTHERORGREQUEST0000" });
    const tasks = await t.run(async (ctx) =>
      (await ctx.db.query("tasks").collect()).filter((x) => x.sourceUrn === CALL_URN),
    );
    expect(tasks).toHaveLength(2);
    await deliver(decided("denied", { orgid: OTHER_ORG }));
    const after = await t.run(async (ctx) =>
      (await ctx.db.query("tasks").collect()).filter((x) => x.sourceUrn === CALL_URN),
    );
    const settledOnes = after.filter((x) => x.callApproval === "denied");
    expect(settledOnes).toHaveLength(1);
    const inOther = await t.run(async (ctx) => {
      const list = await ctx.db.get(settledOnes[0].listId);
      const space = await ctx.db.get(list!.parentId as Id<"spaces">);
      return space!.parentId;
    });
    expect(inOther).toBe(otherWs);
  });

  // Where a held call's task ends, for comparing two delivery orders.
  async function endState() {
    const task = (await heldTask())!;
    const ada = t.withIdentity({ subject: ADA });
    return {
      tasks: await t.run(async (ctx) =>
        (await ctx.db.query("tasks").collect()).filter((x) => x.sourceUrn === CALL_URN).length,
      ),
      callApproval: task.callApproval,
      approved: task.approvedAt !== undefined,
      category: await categoryOf(task._id),
      completed: (await events("task.completed")).map((e) => e.actorId),
      votes: (await events("task.approved")).length,
      asking: (await ada.query(api.tasks.pendingApprovals, {})).length,
      kept: await t.run(async (ctx) => (await ctx.db.query("admetosHeldCallOutcomes").collect()).length),
    };
  }

  async function inOrder(steps: unknown[]) {
    t = convexTest(schema, modules);
    const ws = await seedWorkspace(ORG);
    await seedSubscription(ORG);
    await seedPeople(ws);
    for (const step of steps) expect((await deliver(step)).status).toBe(204);
    return await endState();
  }

  for (const status of ["approved", "denied", "expired"] as const) {
    it(`${status} before the request: the task ends where it would in order`, async () => {
      const expected = await inOrder([heldCall(), decided(status)]);
      expect(expected).toMatchObject({ tasks: 1, callApproval: status, asking: 0, kept: 0 });

      // Before the request there is no task to settle, and none is made.
      t = convexTest(schema, modules);
      const ws = await seedWorkspace(ORG);
      await seedSubscription(ORG);
      await seedPeople(ws);
      expect((await deliver(decided(status))).status).toBe(204);
      expect(await heldTask()).toBeNull();
      expect((await deliver(heldCall())).status).toBe(204);
      expect(await endState()).toEqual(expected);
    });
  }

  it("a run's outcome before the request, and before its decision, converges too", async () => {
    const expected = await inOrder([heldCall(), decided("approved"), executed("failed")]);
    expect(expected).toMatchObject({ callApproval: "failed", approved: true, category: "complete" });
    expect(await inOrder([executed("failed"), decided("approved"), heldCall()])).toEqual(expected);
    expect(await inOrder([decided("approved"), executed("failed"), heldCall()])).toEqual(expected);
    expect(await inOrder([executed("failed"), heldCall(), decided("approved")])).toEqual(expected);
  });

  it("an early outcome redelivered, and its request redelivered, still settle one task once", async () => {
    const expected = await inOrder([heldCall(), decided("denied")]);
    const early = decided("denied");
    const request = heldCall();
    expect(
      await inOrder([
        early,
        early,
        { ...decided("denied"), id: "01JTESTREDELIVEREDEARLY0000" },
        request,
        request,
        { ...heldCall(), id: "01JTESTREPUBLISHEDLATE00000" },
        early,
      ]),
    ).toEqual(expected);
    expect(expected.completed).toEqual(["govern"]);
  });

  it("keeps an early outcome to its own workspace", async () => {
    await setup();
    await seedWorkspace(OTHER_ORG);
    await seedSubscription(OTHER_ORG);
    // The other org's decision comes first; its request never does.
    await deliver(decided("denied", { orgid: OTHER_ORG }));
    expect((await heldTask())!.callApproval).toBeUndefined();
    // This org's own request was already here: nothing kept applies to it.
    await deliver({ ...heldCall(), id: "01JTESTREPUBLISHEDOWNORG000" });
    expect((await heldTask())!.callApproval).toBeUndefined();
    expect(await events("task.completed")).toEqual([]);
  });

  it("ignores anything that is not a held call from Govern", async () => {
    await seedWorkspace(ORG);
    await seedSubscription(ORG);
    for (const e of [
      heldCall({ subject: "urn:admetos:govern:approval:apr_1" }),
      heldCall({ subject: "urn:admetos:podium:call_approval:apr_1" }),
      heldCall({ object: { is: "document", title: "Approve" } }),
      heldCall({ object: { is: "work", title: " " } }),
    ]) {
      expect((await deliver(e)).status).toBe(204);
    }
    expect(await t.run(async (ctx) => ctx.db.query("tasks").collect())).toEqual([]);
  });
});

describe("Accounts lifecycle events", () => {
  const ADA = "usr_ada000001";
  const accounts = (type: string, data: Record<string, unknown>, orgid = ORG) => ({
    ...envelope(type, { org: orgid, by: "usr_admin0001", ...data }, orgid),
    source: "adm://accounts",
    actorid: "accounts",
  });

  async function seedMember(
    workspaceId: Id<"workspaces">,
    userClerkId: string,
    role: "owner" | "admin" | "member" = "member",
  ) {
    await t.run(async (ctx) => {
      await ctx.db.insert("memberships", {
        workspaceId,
        userClerkId,
        role,
        joinedAt: Date.now(),
      });
      await ctx.db.insert("admetosPersonTokens", {
        tokenHash: `${userClerkId}`.padEnd(64, "0"),
        userClerkId,
        workspaceId,
        scopes: ["context:read"],
        expiresAt: Date.now() + 60_000,
        createdAt: Date.now(),
      });
    });
  }
  const memberships = (ws: Id<"workspaces">) =>
    t.run(async (ctx) =>
      (await ctx.db.query("memberships").collect()).filter(
        (m) => m.workspaceId === ws,
      ),
    );
  const personTokens = () =>
    t.run(async (ctx) => ctx.db.query("admetosPersonTokens").collect());

  it("declares exactly what it subscribes to, so an install grants it", () => {
    expect(manifest.events.subscribes.map((s) => s.filter)).toEqual([
      ...CONSUMED_EVENT_TYPES,
    ]);
    for (const s of manifest.events.subscribes) {
      expect(s.endpoint).toBe("https://www.operate.to/admetos/events");
    }
  });

  it("subscribes to every Accounts type the contracts define", () => {
    for (const type of [
      ACCOUNTS_MEMBER_REMOVED,
      ACCOUNTS_MEMBER_ROLE_CHANGED,
      ACCOUNTS_MEMBER_TEAMS_CHANGED,
      ACCOUNTS_TEAM_UPDATED,
      ACCOUNTS_TEAM_DELETED,
      ACCOUNTS_ORGANIZATION_DELETED,
      ACCOUNTS_INSTALLATION_REMOVED,
      ACCOUNTS_AGENT_REVOKED,
      ACCOUNTS_PERSON_ERASED,
      ACCOUNTS_SIGNING_KEY_RETIRED,
    ]) {
      expect(CONSUMED_EVENT_TYPES).toContain(type);
    }
  });

  it("remembers a retired signing key for the deployment, whichever org's subscription delivered it", async () => {
    await seedSubscription(ORG);
    const retired = (kid: unknown) => envelope(ACCOUNTS_SIGNING_KEY_RETIRED, { kid });
    const isRetired = (kid: string) => t.query(api.users.isAdmetosSigningKeyRetired, { kid });

    expect(await isRetired("k1")).toBe(false);
    // No workspace mirrors the org yet, and the payload names none: still applied.
    const event = retired("k1");
    expect((await deliver(event)).status).toBe(204);
    expect(await isRetired("k1")).toBe(true);
    expect(await isRetired("k2")).toBe(false);

    expect((await deliver(event)).status).toBe(204);
    expect((await deliver(retired("k2"))).status).toBe(204);
    expect((await deliver(retired("../not a kid"))).status).toBe(204);
    const row = await t.run(async (ctx) =>
      (await ctx.db.query("platformSettings").collect()).find(
        (r) => r.key === "admetos.retiredSigningKeys",
      ),
    );
    expect(row!.value).toEqual(["k1", "k2"]);

    // Unsigned, it changes nothing.
    expect((await deliver(retired("k3"), { header: null })).status).toBe(401);
    expect(await isRetired("k3")).toBe(false);
  });

  it("a person removed from the org loses the mirrored membership and their gateway tokens", async () => {
    const ws = await seedWorkspace(ORG);
    const other = await seedWorkspace(OTHER_ORG);
    await seedMember(ws, ADA);
    await seedMember(ws, "usr_bob000001");
    await seedMember(other, ADA);
    await seedSubscription(ORG);

    const res = await deliver(
      accounts(ACCOUNTS_MEMBER_REMOVED, {
        memberId: "mem_1",
        userId: ADA,
        role: "member",
        reason: "removed",
      }),
    );
    expect(res.status).toBe(204);
    expect((await memberships(ws)).map((m) => m.userClerkId)).toEqual(["usr_bob000001"]);
    // Another org's workspace keeps them, and their tokens there.
    expect((await memberships(other)).map((m) => m.userClerkId)).toEqual([ADA]);
    const tokens = await personTokens();
    expect(tokens.filter((r) => r.userClerkId === ADA).map((r) => r.workspaceId)).toEqual([other]);
  });

  it("records the removal, ignores a replay, refuses a bad signature and stays in its org", async () => {
    const ws = await seedWorkspace(ORG);
    const other = await seedWorkspace(OTHER_ORG);
    await seedMember(ws, ADA, "admin");
    await seedMember(other, ADA);
    await seedSubscription(ORG);
    await seedSubscription(OTHER_ORG, "whsec_other", "sub_other01");
    await t.run(async (ctx) =>
      ctx.db.insert("users", { clerkId: ADA, email: "ada@example.com", name: "Ada" }),
    );
    const removed = accounts(ACCOUNTS_MEMBER_REMOVED, {
      memberId: "mem_1",
      userId: ADA,
      role: "admin",
      reason: "left",
    });

    expect((await deliver(removed, { secret: "whsec_wrong" })).status).toBe(401);
    expect(await memberships(ws)).toHaveLength(1);

    expect((await deliver(removed)).status).toBe(204);
    expect(await memberships(ws)).toHaveLength(0);
    const audit = await events("member.removed");
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      scopeId: ws,
      actorType: "system",
      actorId: "admetos",
      entityId: ADA,
      entityTitle: "Ada",
      payload: { source: "admetos", role: "admin", reason: "left" },
    });

    // The bus redelivers the same event: nothing more happens.
    await seedMember(ws, ADA);
    expect((await deliver(removed)).status).toBe(204);
    expect(await memberships(ws)).toHaveLength(1);
    expect(await events("member.removed")).toHaveLength(1);

    // The other org's workspace never moved.
    expect((await memberships(other)).map((m) => m.userClerkId)).toEqual([ADA]);
  });

  it("removing the owner gives up the ownership Operate derived", async () => {
    const ws = await seedWorkspace(ORG);
    await seedMember(ws, "usr_owner001", "owner");
    await seedSubscription(ORG);
    await deliver(
      accounts(ACCOUNTS_MEMBER_REMOVED, {
        memberId: "mem_1",
        userId: "usr_owner001",
        role: "owner",
        reason: "left",
      }),
    );
    const workspace = await t.run(async (ctx) => ctx.db.get(ws));
    expect(workspace!.ownerClerkId).toBe(`admetos-org:${ORG}`);
    expect(await memberships(ws)).toHaveLength(0);
  });

  it("a role change sets the mirrored role and never adds anyone", async () => {
    const ws = await seedWorkspace(ORG);
    await seedMember(ws, ADA, "member");
    await seedSubscription(ORG);
    await deliver(
      accounts(ACCOUNTS_MEMBER_ROLE_CHANGED, {
        memberId: "mem_1",
        userId: ADA,
        role: "admin",
        previousRole: "member",
      }),
    );
    await deliver(
      accounts(ACCOUNTS_MEMBER_ROLE_CHANGED, {
        memberId: "mem_2",
        userId: "usr_stranger1",
        role: "owner",
        previousRole: "member",
      }),
    );
    const rows = await memberships(ws);
    expect(rows.map((m) => [m.userClerkId, m.role])).toEqual([[ADA, "admin"]]);
    expect(await events("member.role_changed")).toMatchObject([
      { entityId: ADA, payload: { role: "admin", previousRole: "member" } },
    ]);
  });

  describe("membership versions (Admetos membershipChangeApplies)", () => {
    const roleChanged = (role: string, previousRole: string, membershipVersion?: number) =>
      accounts(ACCOUNTS_MEMBER_ROLE_CHANGED, {
        memberId: "mem_1",
        userId: ADA,
        role,
        previousRole,
        ...(membershipVersion === undefined ? {} : { membershipVersion }),
      });
    const signIn = (role: "owner" | "admin" | "member", membershipVersion?: number) =>
      t
        .withIdentity({
          subject: ADA,
          issuer: ENV.ADMETOS_ISSUER,
          email: "ada@acme.test",
          emailVerified: true,
          name: "Ada",
          org: {
            id: ORG,
            slug: "acme",
            name: "Acme",
            role,
            ...(membershipVersion === undefined ? {} : { membershipVersion }),
          },
        })
        .mutation(api.users.ensureCurrent, {});
    const mark = () =>
      t.run(async (ctx) =>
        (await ctx.db.query("admetosMembershipMarks").collect()).map((r) => [
          r.admetosOrgId,
          r.userClerkId,
          r.version,
        ]),
      );

    it("role changes delivered out of order leave the newer role, and redeliveries change nothing", async () => {
      const ws = await seedWorkspace(ORG);
      await seedMember(ws, ADA, "admin");
      await seedSubscription(ORG);
      // Accounts: admin -> owner (v2) -> member (v3). The bus delivers v3 first.
      const v2 = roleChanged("owner", "admin", 2);
      const v3 = roleChanged("member", "owner", 3);
      for (const e of [v3, v2, v3, v2]) expect((await deliver(e)).status).toBe(204);
      expect((await memberships(ws)).map((m) => m.role)).toEqual(["member"]);
      // The stale owner change never made them the owner either.
      expect((await t.run(async (ctx) => ctx.db.get(ws)))!.ownerClerkId).toBe("usr_owner001");
      expect(await events("member.role_changed")).toMatchObject([
        { entityId: ADA, payload: { role: "member", previousRole: "admin" } },
      ]);
      expect(await mark()).toEqual([[ORG, ADA, 3]]);
      // Once a stamped change applied, an unstamped one is older.
      await deliver(roleChanged("admin", "member"));
      expect((await memberships(ws)).map((m) => m.role)).toEqual(["member"]);
    });

    it("a token minted before a removal does not add the person back; a token after it does", async () => {
      const ws = await seedWorkspace(ORG);
      await seedSubscription(ORG);
      await signIn("admin", 4);
      expect((await memberships(ws)).map((m) => [m.userClerkId, m.role])).toEqual([[ADA, "admin"]]);

      await deliver(
        accounts(ACCOUNTS_MEMBER_REMOVED, {
          memberId: "mem_1",
          userId: ADA,
          role: "admin",
          reason: "removed",
          membershipVersion: 5,
        }),
      );
      expect(await memberships(ws)).toHaveLength(0);
      // The mark outlives the membership it guarded.
      expect(await mark()).toEqual([[ORG, ADA, 5]]);

      // The ID token from before the removal is still unexpired.
      await signIn("admin", 4);
      await signIn("admin");
      expect(await memberships(ws)).toHaveLength(0);

      // Invited back: Accounts moved the version again, and the new token applies.
      await signIn("member", 6);
      expect((await memberships(ws)).map((m) => [m.userClerkId, m.role])).toEqual([[ADA, "member"]]);
      expect(await mark()).toEqual([[ORG, ADA, 6]]);
    });

    it("a removal that arrives before any workspace mirrors the org still outranks an older token", async () => {
      await seedSubscription(ORG);
      await deliver(
        accounts(ACCOUNTS_MEMBER_REMOVED, {
          memberId: "mem_1",
          userId: ADA,
          role: "owner",
          reason: "left",
          membershipVersion: 3,
        }),
      );
      await signIn("owner", 2);
      const workspaces = await t.run(async (ctx) => ctx.db.query("workspaces").collect());
      // The org is mirrored, but nobody holds it on a token from before the removal.
      expect(workspaces.map((w) => [w.admetosOrgId, w.ownerClerkId])).toEqual([
        [ORG, `admetos-org:${ORG}`],
      ]);
      expect(await memberships(workspaces[0]!._id)).toHaveLength(0);
    });

    it("an erasure applies whatever its version", async () => {
      const ws = await seedWorkspace(ORG);
      await seedMember(ws, ADA, "admin");
      await seedSubscription(ORG);
      await deliver(roleChanged("member", "admin", 7));
      await deliver(accounts(ACCOUNTS_PERSON_ERASED, { userId: ADA, by: ADA, membershipVersion: 2 }));
      expect(await memberships(ws)).toHaveLength(0);
      expect(await mark()).toEqual([[ORG, ADA, 7]]);
    });
  });

  it("ignores a payload whose org disagrees with the envelope", async () => {
    const ws = await seedWorkspace(ORG);
    await seedMember(ws, ADA);
    await seedSubscription(ORG);
    const body = accounts(ACCOUNTS_MEMBER_REMOVED, {
      memberId: "mem_1",
      userId: ADA,
      role: "member",
      reason: "removed",
    });
    body.data = { ...body.data, org: OTHER_ORG };
    expect((await deliver(body)).status).toBe(204);
    expect(await memberships(ws)).toHaveLength(1);
  });

  it("Accounts revoking an agent pauses it and deletes its tokens", async () => {
    const ws = await seedWorkspace(ORG);
    const a = await seedAgent(ws);
    await seedSubscription(ORG);
    await t.run(async (ctx) =>
      ctx.db.insert("admetosAgentTokens", {
        tokenHash: "c".repeat(64),
        agentId: a,
        scopes: ["context:read"],
        expiresAt: Date.now() + 60_000,
        createdAt: Date.now(),
      }),
    );
    await deliver(accounts(ACCOUNTS_AGENT_REVOKED, { agentId: AGENT_ID }));
    expect((await agent(a))!.status).toBe("paused");
    expect(await t.run(async (ctx) => ctx.db.query("admetosAgentTokens").collect())).toHaveLength(0);
    expect(await events("agent.paused")).toHaveLength(1);
  });

  it("uninstalling Operate stops every Admetos credential but keeps the members", async () => {
    const ws = await seedWorkspace(ORG);
    const a = await seedAgent(ws);
    await seedMember(ws, ADA);
    await seedSubscription(ORG);
    // Another app's uninstall is not about Operate.
    await deliver(
      accounts(ACCOUNTS_INSTALLATION_REMOVED, {
        appId: "podium",
        installationId: "ins_1",
      }),
    );
    expect((await agent(a))!.status).toBe("active");
    await deliver(
      accounts(ACCOUNTS_INSTALLATION_REMOVED, {
        appId: "operate",
        installationId: "ins_2",
      }),
    );
    expect((await agent(a))!.status).toBe("paused");
    expect(await personTokens()).toHaveLength(0);
    expect(await memberships(ws)).toHaveLength(1);
  });

  it("deleting the org removes every mirrored membership and credential, not the work", async () => {
    const ws = await seedWorkspace(ORG);
    const a = await seedAgent(ws);
    await seedMember(ws, ADA, "owner");
    await seedMember(ws, "usr_bob000001");
    await seedSubscription(ORG);
    await deliver(accounts(ACCOUNTS_ORGANIZATION_DELETED, {}));
    expect(await memberships(ws)).toHaveLength(0);
    expect(await personTokens()).toHaveLength(0);
    expect((await agent(a))!.status).toBe("paused");
    expect(await t.run(async (ctx) => ctx.db.get(ws))).not.toBeNull();
  });

  describe("person.erased", () => {
    const erased = (orgid = ORG) =>
      accounts(ACCOUNTS_PERSON_ERASED, { userId: ADA, by: ADA }, orgid);

    async function seedPerson(ws: Id<"workspaces">, other: Id<"workspaces">) {
      await t.run(async (ctx) => {
        await ctx.db.insert("users", {
          clerkId: ADA,
          email: "ada@example.com",
          emailVerified: true,
          name: "Ada Lovelace",
          imageUrl: "https://img.example/ada.png",
        });
        await ctx.db.insert("uiPreferences", { userClerkId: ADA, appearance: {}, updatedAt: Date.now() });
        await ctx.db.insert("mentions", {
          mentionedClerkId: ADA,
          parentType: "workspace",
          parentId: ws,
          createdAt: Date.now(),
        });
        for (const scopeId of [ws, other]) {
          await ctx.db.insert("pages", {
            title: "Plan",
            markdown: "# Plan",
            scopeType: "workspace",
            scopeId,
            position: 0,
            createdByActorId: ADA,
            createdByName: "Ada Lovelace",
            createdAt: Date.now(),
            updatedAt: Date.now(),
          });
          await ctx.db.insert("events", {
            scopeType: "workspace",
            scopeId,
            type: "task.created",
            actorType: "user",
            actorId: ADA,
            actorName: "Ada Lovelace",
            entityType: "task",
            entityId: "task_1",
            entityTitle: "Ship it",
            createdAt: Date.now(),
          });
        }
      });
    }
    const user = () =>
      t.run(async (ctx) =>
        (await ctx.db.query("users").collect()).find((u) => u.clerkId === ADA) ?? null,
      );
    const pagesIn = (ws: Id<"workspaces">) =>
      t.run(async (ctx) =>
        (await ctx.db.query("pages").collect()).filter((p) => p.scopeId === ws),
      );
    const authoredIn = (ws: Id<"workspaces">) =>
      t.run(async (ctx) =>
        (await ctx.db.query("events").collect()).filter(
          (e) => e.scopeId === ws && e.type === "task.created",
        ),
      );

    it("is declared in the manifest and the consumed types alike", () => {
      expect(CONSUMED_EVENT_TYPES).toContain(ACCOUNTS_PERSON_ERASED);
      expect(manifest.events.subscribes.map((s) => s.filter)).toContain(
        ACCOUNTS_PERSON_ERASED,
      );
    });

    it("renames them inside bodies, previews, revisions, invites and notifications, and drops stale embeddings", async () => {
      const BOB = "usr_bob000001";
      const ws = await seedWorkspace(ORG);
      const other = await seedWorkspace(OTHER_ORG);
      await seedMember(ws, ADA);
      await seedMember(ws, BOB);
      await seedSubscription(ORG);
      const ada = (text: string) => text.replace("@A", `@[Ada Lovelace](${ADA})`);
      const ids = await t.run(async (ctx) => {
        const now = Date.now();
        await ctx.db.insert("users", {
          clerkId: ADA,
          email: "ada@example.com",
          emailVerified: true,
          name: "Ada Lovelace",
        });
        const space = await ctx.db.insert("spaces", {
          name: "Archive",
          parentType: "workspace",
          parentId: ws,
          position: 0,
          createdAt: now,
          archivedAt: now,
        });
        const listId = await ctx.db.insert("lists", {
          name: "Launch",
          parentType: "space",
          parentId: space,
          position: 0,
          createdAt: now,
        });
        const statusId = await ctx.db.insert("listStatuses", {
          listId,
          name: "To Do",
          color: "#888888",
          category: "open",
          position: 0,
          createdAt: now,
        });
        const task = await ctx.db.insert("tasks", {
          listId,
          title: "Ship it",
          description: ada("Pair with @A on the copy."),
          statusId,
          assigneeClerkIds: [],
          createdByClerkId: BOB,
          position: 0,
          createdAt: now,
        });
        await ctx.db.insert("revisions", {
          parentType: "task",
          parentId: task,
          body: ada("@A wants the intro shorter."),
          status: "addressed",
          requestedByActorId: ADA,
          requestedByName: "Ada Lovelace",
          addressedByActorId: BOB,
          addressedByName: "Bob",
          responseNote: ada("Done, @A."),
          createdAt: now,
        });
        await ctx.db.insert("revisions", {
          parentType: "list",
          parentId: listId,
          body: "Tighten the board.",
          status: "addressed",
          requestedByActorId: BOB,
          requestedByName: "Bob",
          addressedByActorId: ADA,
          addressedByName: "Ada Lovelace",
          createdAt: now,
        });
        // A comment by Bob that mentions Ada and himself, indexed for search.
        const message = await ctx.db.insert("messages", {
          parentType: "task",
          parentId: task,
          authorClerkId: BOB,
          body: ada(`Ask @A and @[Bob](${BOB}) about the long launch copy today.`),
          createdAt: now,
        });
        for (const mentioned of [ADA, BOB]) {
          await ctx.db.insert("mentions", {
            messageId: message,
            mentionedClerkId: mentioned,
            parentType: "task",
            parentId: task,
            createdAt: now,
          });
        }
        for (const [parentType, parentId] of [
          ["message", message],
          ["task", task],
        ] as const) {
          await ctx.db.insert("embeddings", {
            parentType,
            parentId,
            scopeType: "workspace",
            scopeId: ws,
            textPreview: "Ask @Ada Lovelace about the copy",
            embedding: [],
            updatedAt: now,
          });
        }
        // A page here mentioning both; one in another org's workspace too.
        const page = await ctx.db.insert("pages", {
          title: "Plan",
          markdown: ada("See @A."),
          scopeType: "workspace",
          scopeId: ws,
          position: 0,
          createdByActorId: BOB,
          createdByName: "Bob",
          createdAt: now,
          updatedAt: now,
        });
        await ctx.db.insert("mentions", {
          mentionedClerkId: BOB,
          parentType: "page",
          parentId: page,
          snippet: "See @Ada Lovelace and @Bob.",
          byName: "Ada Lovelace",
          createdAt: now,
        });
        const elsewhere = await ctx.db.insert("pages", {
          title: "Theirs",
          markdown: ada("Ping @A."),
          scopeType: "workspace",
          scopeId: other,
          position: 0,
          createdByActorId: BOB,
          createdByName: "Bob",
          createdAt: now,
          updatedAt: now,
        });
        await ctx.db.insert("mentions", {
          mentionedClerkId: ADA,
          parentType: "page",
          parentId: elsewhere,
          createdAt: now,
        });
        await ctx.db.insert("notifications", {
          userClerkId: BOB,
          type: "mention",
          title: "Ada Lovelace mentioned you",
          body: "@Ada Lovelace look at this",
          createdAt: now,
        });
        const pending = await ctx.db.insert("invites", {
          workspaceId: other,
          email: "ada@example.com",
          role: "member",
          token: "tok_pending",
          invitedByClerkId: BOB,
          createdAt: now,
        });
        await ctx.db.insert("invites", {
          workspaceId: ws,
          email: "ada@example.com",
          role: "member",
          token: "tok_accepted",
          invitedByClerkId: BOB,
          acceptedAt: now,
          acceptedByClerkId: ADA,
          createdAt: now,
        });
        return { pending, task, message };
      });

      expect((await deliver(erased())).status).toBe(204);

      const dump = JSON.stringify(
        await t.run(async (ctx) =>
          Promise.all(
            (
              [
                "users",
                "tasks",
                "revisions",
                "messages",
                "mentions",
                "pages",
                "notifications",
                "invites",
                "embeddings",
              ] as const
            ).map((table) => ctx.db.query(table).collect()),
          ),
        ),
      );
      expect(dump).not.toContain("Ada");
      expect(dump).not.toContain("ada@example.com");

      await t.run(async (ctx) => {
        const message = await ctx.db.get(ids.message);
        expect(message!.body).toBe(
          `Ask @[${FORMER_MEMBER}](${ADA}) and @[Bob](${BOB}) about the long launch copy today.`,
        );
        // Bob's own mention of the comment stays; the stale vectors go.
        expect((await ctx.db.query("mentions").collect()).map((m) => m.mentionedClerkId)).toEqual([
          BOB,
          BOB,
        ]);
        expect(await ctx.db.query("embeddings").collect()).toHaveLength(0);
        const revisions = await ctx.db.query("revisions").collect();
        expect(revisions.map((r) => [r.requestedByName, r.addressedByName])).toEqual([
          [FORMER_MEMBER, "Bob"],
          ["Bob", FORMER_MEMBER],
        ]);
        expect(await ctx.db.get(ids.pending)).toMatchObject({ email: "" });
        expect((await ctx.db.get(ids.pending))!.revokedAt).toBeTypeOf("number");
      });
    });

    it("erases the profile, their own rows and their name on this workspace's records, keeping the work", async () => {
      const ws = await seedWorkspace(ORG);
      const other = await seedWorkspace(OTHER_ORG);
      await seedMember(ws, ADA);
      await seedMember(other, ADA);
      await seedPerson(ws, other);
      await seedSubscription(ORG);

      // member.removed came first, as Accounts sends it.
      await deliver(
        accounts(ACCOUNTS_MEMBER_REMOVED, {
          memberId: "mem_1",
          userId: ADA,
          role: "member",
          reason: "left",
          by: ADA,
        }),
      );
      expect((await deliver(erased())).status).toBe(204);

      const row = await user();
      expect(row).toMatchObject({ clerkId: ADA, name: FORMER_MEMBER, email: "" });
      expect(row!.imageUrl).toBeUndefined();
      expect(row!.erasedAt).toBeTypeOf("number");
      expect(await t.run(async (ctx) => ctx.db.query("uiPreferences").collect())).toHaveLength(0);
      expect(await t.run(async (ctx) => ctx.db.query("mentions").collect())).toHaveLength(0);

      // The work stays, without their name.
      const [page] = await pagesIn(ws);
      expect(page).toMatchObject({ title: "Plan", createdByActorId: ADA, createdByName: FORMER_MEMBER });
      expect((await authoredIn(ws))[0].actorName).toBe(FORMER_MEMBER);
      const audit = await events("member.removed");
      expect(audit).toHaveLength(1);
      expect(audit[0].entityTitle).toBe(FORMER_MEMBER);

      // Another org's workspace waits for its own event.
      expect((await pagesIn(other))[0].createdByName).toBe("Ada Lovelace");
      expect((await authoredIn(other))[0].actorName).toBe("Ada Lovelace");
      expect((await memberships(other)).map((m) => m.userClerkId)).toEqual([ADA]);
    });

    it("ends access when it arrives before member.removed, and a replay is a no-op", async () => {
      const ws = await seedWorkspace(ORG);
      await seedMember(ws, ADA, "admin");
      await seedPerson(ws, ws);
      await seedSubscription(ORG);
      const event = erased();

      expect((await deliver(event)).status).toBe(204);
      expect(await memberships(ws)).toHaveLength(0);
      expect((await personTokens()).filter((r) => r.userClerkId === ADA)).toHaveLength(0);
      expect(await events("member.removed")).toHaveLength(1);
      const erasedAt = (await user())!.erasedAt;

      expect((await deliver(event)).status).toBe(204);
      expect((await user())!.erasedAt).toBe(erasedAt);
      expect(await events("member.removed")).toHaveLength(1);

      // The late member.removed finds nothing left to do.
      await deliver(
        accounts(ACCOUNTS_MEMBER_REMOVED, {
          memberId: "mem_1",
          userId: ADA,
          role: "admin",
          reason: "left",
          by: ADA,
        }),
      );
      expect(await events("member.removed")).toHaveLength(1);
      expect((await user())!.name).toBe(FORMER_MEMBER);
    });

    it("deletes every OAuth grant they approved and renames name-only copies in each workspace's turn", async () => {
      const BOB = "usr_bob000001";
      const ws = await seedWorkspace(ORG);
      const other = await seedWorkspace(OTHER_ORG);
      await seedMember(ws, ADA);
      await seedMember(other, ADA);
      await seedPerson(ws, other);
      await seedSubscription(ORG);
      await seedSubscription(OTHER_ORG, "whsec_other", "sub_other001");
      const wsAgent = await seedAgent(ws);
      const ids = await t.run(async (ctx) => {
        const personalAgent = await ctx.db.insert("agents", {
          name: "ada-bot",
          parentType: "user",
          parentId: ADA,
          status: "active",
          role: "member",
          createdByClerkId: ADA,
          createdAt: Date.now(),
        });
        const grant = (agentId: Id<"agents">, userClerkId: string, n: number) => ({
          tokenHash: `t${n}`.padEnd(64, "0"),
          refreshTokenHash: `r${n}`.padEnd(64, "0"),
          clientId: "client_1",
          scopes: ["operate:read"],
          agentId,
          userClerkId,
          expiresAt: Date.now() + 60_000,
          refreshExpiresAt: Date.now() + 600_000,
          createdAt: Date.now(),
        });
        await ctx.db.insert("oauthAccessTokens", grant(personalAgent, ADA, 1));
        await ctx.db.insert("oauthAccessTokens", grant(wsAgent, ADA, 2));
        await ctx.db.insert("oauthAccessTokens", grant(wsAgent, BOB, 3));
        await ctx.db.insert("oauthAuthorizationCodes", {
          codeHash: "c1".padEnd(64, "0"),
          clientId: "client_1",
          redirectUri: "https://client.example/cb",
          codeChallenge: "x".repeat(43),
          scopes: ["operate:read"],
          agentId: personalAgent,
          userClerkId: ADA,
          expiresAt: Date.now() + 60_000,
          createdAt: Date.now(),
        });

        // Their personal space: a page they edited, with its history.
        const personalPage = await ctx.db.insert("pages", {
          title: "Notes",
          markdown: "notes",
          scopeType: "user",
          scopeId: ADA,
          position: 0,
          createdByActorId: ADA,
          createdByName: "Ada Lovelace",
          createdAt: Date.now(),
          updatedAt: Date.now(),
        });
        await ctx.db.insert("pageRevisions", {
          pageId: personalPage,
          title: "Notes",
          markdown: "older notes",
          actorId: ADA,
          actorName: "Ada Lovelace",
          createdAt: Date.now(),
          updatedAt: Date.now(),
        });

        // Copies that carry only the name, in both workspaces.
        const pageMentions: Id<"mentions">[] = [];
        const roomMentions: Id<"mentions">[] = [];
        const channels: Id<"channels">[] = [];
        for (const scopeId of [ws, other]) {
          const page = (await ctx.db.query("pages").collect()).find(
            (p) => p.scopeId === scopeId,
          )!;
          await ctx.db.insert("pageRevisions", {
            pageId: page._id,
            title: "Plan",
            markdown: "# Draft",
            actorId: ADA,
            actorName: "Ada Lovelace",
            createdAt: Date.now(),
            updatedAt: Date.now(),
          });
          pageMentions.push(
            await ctx.db.insert("mentions", {
              mentionedClerkId: BOB,
              parentType: "page",
              parentId: page._id,
              snippet: "ask Bob",
              byName: "Ada Lovelace",
              createdAt: Date.now(),
            }),
          );
          await ctx.db.insert("buzzChannels", {
            scopeType: "workspace",
            scopeId,
            channelId: "chan_1",
            name: "general",
            displayName: "general",
            channelType: "stream",
            visibility: "open",
            description: "",
            createdByActorId: BOB,
            createdAt: Date.now(),
            updatedAt: Date.now(),
            memberCount: 2,
            lastActivityAt: Date.now(),
          });
          roomMentions.push(
            await ctx.db.insert("mentions", {
              mentionedClerkId: BOB,
              parentType: "room",
              parentId: `workspace|${scopeId}|chan_1`,
              snippet: "hi Bob",
              byName: "Ada Lovelace",
              createdAt: Date.now(),
            }),
          );
          channels.push(
            await ctx.db.insert("channels", {
              scopeType: "workspace",
              scopeId,
              name: "ops",
              createdByActorId: BOB,
              createdAt: Date.now(),
              lastMessageByName: "Ada Lovelace",
            }),
          );
        }
        // A mention of Ada is her own inbox, and goes with it.
        const adasInbox = await ctx.db.insert("mentions", {
          mentionedClerkId: ADA,
          parentType: "page",
          parentId: personalPage,
          byName: "Bob Builder",
          createdAt: Date.now(),
        });
        return { personalPage, pageMentions, roomMentions, channels, adasInbox };
      });

      expect((await deliver(erased())).status).toBe(204);

      const grants = await t.run(async (ctx) => ({
        tokens: await ctx.db.query("oauthAccessTokens").collect(),
        codes: await ctx.db.query("oauthAuthorizationCodes").collect(),
      }));
      expect(grants.tokens.map((r) => r.userClerkId)).toEqual([BOB]);
      expect(grants.codes).toHaveLength(0);

      const read = () =>
        t.run(async (ctx) => ({
          personalPage: await ctx.db.get(ids.personalPage),
          revisions: await ctx.db.query("pageRevisions").collect(),
          pageMentions: await Promise.all(ids.pageMentions.map((id) => ctx.db.get(id))),
          roomMentions: await Promise.all(ids.roomMentions.map((id) => ctx.db.get(id))),
          channels: await Promise.all(ids.channels.map((id) => ctx.db.get(id))),
        }));
      let after = await read();
      expect(after.personalPage!.createdByName).toBe(FORMER_MEMBER);
      const revisionNames = (pageIds: string[]) =>
        after.revisions.filter((r) => pageIds.includes(r.pageId)).map((r) => r.actorName);
      expect(revisionNames([ids.personalPage])).toEqual([FORMER_MEMBER]);
      const wsPage = (await pagesIn(ws))[0]._id;
      const otherPage = (await pagesIn(other))[0]._id;
      expect(revisionNames([wsPage])).toEqual([FORMER_MEMBER]);
      expect(after.pageMentions.map((m) => m!.byName)).toEqual([FORMER_MEMBER, "Ada Lovelace"]);
      expect(after.roomMentions.map((m) => m!.byName)).toEqual([FORMER_MEMBER, "Ada Lovelace"]);
      expect(after.channels.map((c) => c!.lastMessageByName)).toEqual([FORMER_MEMBER, "Ada Lovelace"]);
      expect(revisionNames([otherPage])).toEqual(["Ada Lovelace"]);
      expect(await t.run(async (ctx) => ctx.db.get(ids.adasInbox))).toBeNull();

      // The other workspace's event comes after the profile lost the name,
      // and still finds its name-only copies through its own records.
      expect((await deliver(erased(OTHER_ORG), { secret: "whsec_other" })).status).toBe(204);
      after = await read();
      expect(revisionNames([otherPage])).toEqual([FORMER_MEMBER]);
      expect(after.pageMentions.map((m) => m!.byName)).toEqual([FORMER_MEMBER, FORMER_MEMBER]);
      expect(after.roomMentions.map((m) => m!.byName)).toEqual([FORMER_MEMBER, FORMER_MEMBER]);
      expect(after.channels.map((c) => c!.lastMessageByName)).toEqual([FORMER_MEMBER, FORMER_MEMBER]);
      expect(
        (await t.run(async (ctx) => ctx.db.query("oauthAccessTokens").collect())).map(
          (r) => r.userClerkId,
        ),
      ).toEqual([BOB]);
    });

    it("refuses a bad signature, and an org Operate does not mirror touches nothing", async () => {
      const ws = await seedWorkspace(ORG);
      await seedMember(ws, ADA);
      await seedPerson(ws, ws);
      await seedSubscription(ORG);
      await seedSubscription("org_unknown1", "whsec_unknown", "sub_unknown1");

      expect((await deliver(erased(), { secret: "whsec_wrong" })).status).toBe(401);
      expect((await deliver(erased("org_unknown1"), { secret: "whsec_unknown" })).status).toBe(204);
      expect((await user())!.name).toBe("Ada Lovelace");
      expect(await memberships(ws)).toHaveLength(1);
      expect((await pagesIn(ws))[0].createdByName).toBe("Ada Lovelace");
    });
  });
});

describe("registry holds (Admetos ADR 0055)", () => {
  const held = (agentId: Id<"agents">, seq: number, kind: "pause" | "stop" = "pause") => {
    const urn = `urn:admetos:operate:agent:${agentId}`;
    return {
      ...envelope(EVENTS_AGENT_HELD, { hold: { urn, kind, reason: "admin", by: "usr_admin", at: new Date().toISOString(), seq } }),
      source: "adm://events",
      actorid: "events",
      subject: urn,
    };
  };
  const released = (agentId: Id<"agents">, seq: number) => {
    const urn = `urn:admetos:operate:agent:${agentId}`;
    return { ...envelope(EVENTS_AGENT_RELEASED, { urn, by: "usr_admin", at: new Date().toISOString(), seq }), source: "adm://events", actorid: "events", subject: urn };
  };

  it("pauses on a hold, ignores an older notice, and a release lifts only what the hold did", async () => {
    const ws = await seedWorkspace(ORG);
    await seedSubscription(ORG);
    const id = await seedAgent(ws);
    expect((await deliver(held(id, 1))).status).toBe(204);
    expect(await agent(id)).toMatchObject({ status: "paused", admetosHold: "pause", admetosHoldSeq: 1 });
    expect(await events("agent.paused")).toHaveLength(1);
    // An older release changes nothing; the newer one resumes it.
    await deliver(released(id, 1));
    expect((await agent(id))!.status).toBe("paused");
    await deliver(released(id, 2));
    expect(await agent(id)).toMatchObject({ status: "active", admetosHoldSeq: 2 });
    expect((await agent(id))!.admetosHold).toBeUndefined();
    // Paused by a person here: a hold and its release leave it paused.
    await t.run(async (ctx) => ctx.db.patch(id, { status: "paused" }));
    await deliver(held(id, 3));
    await deliver(released(id, 4));
    expect((await agent(id))!.status).toBe("paused");
  });

  it("a stop pauses it, marks the stop and revokes its Admetos tokens", async () => {
    const ws = await seedWorkspace(ORG);
    await seedSubscription(ORG);
    const id = await seedAgent(ws);
    await t.run(async (ctx) => ctx.db.insert("admetosAgentTokens", { tokenHash: "h1", agentId: id, scopes: ["context:read"], expiresAt: Date.now() + 60_000, createdAt: Date.now() }));
    await deliver(held(id, 1, "stop"));
    expect(await agent(id)).toMatchObject({ status: "paused", admetosHold: "stop", stopRequestedBy: "admetos" });
    expect(await t.run(async (ctx) => ctx.db.query("admetosAgentTokens").collect())).toEqual([]);
  });

  it("touches no agent in another org's workspace, and nothing for a malformed notice", async () => {
    const ws = await seedWorkspace(ORG);
    const other = await seedWorkspace(OTHER_ORG);
    await seedSubscription(ORG);
    await seedSubscription(OTHER_ORG);
    const theirs = await seedAgent(other);
    await deliver(held(theirs, 1));
    expect((await agent(theirs))!.status).toBe("active");
    const mine = await seedAgent(ws);
    const bad = held(mine, 1);
    (bad.data as { hold: { urn: string } }).hold.urn = "urn:admetos:operate:agent:someone_else";
    await deliver(bad);
    expect((await agent(mine))!.status).toBe("active");
  });
});

describe("Admetos teams (ADR 0042, 0044)", () => {
  const ADA = "usr_ada000001";
  const BOB = "usr_bob000001";
  const DESIGN = `tem_${"d".repeat(26)}`;
  const SUPPORT = `tem_${"s".repeat(26)}`;
  const HANDLE = "apr_00000000000000000000000002";
  const CALL_URN = `urn:admetos:govern:call_approval:${HANDLE}`;
  const accounts = (type: string, data: Record<string, unknown>) => ({
    ...envelope(type, { org: ORG, by: "usr_admin0001", ...data }),
    source: "adm://accounts",
    actorid: "accounts",
  });
  const footing = (userId: string, teams: string[], membershipVersion: number, role = "member") =>
    accounts(ACCOUNTS_MEMBER_TEAMS_CHANGED, { userId, role, teams, membershipVersion });
  const teamsOf = (ws: Id<"workspaces">, userId: string) =>
    t.run(async (ctx) =>
      (await ctx.db.query("memberships").collect()).find((m) => m.workspaceId === ws && m.userClerkId === userId)?.admetosTeams,
    );

  async function seedPeople(ws: Id<"workspaces">) {
    await t.run(async (ctx) => {
      for (const id of [ADA, BOB]) {
        await ctx.db.insert("users", { clerkId: id, email: `${id}@example.com`, name: id });
        await ctx.db.insert("memberships", { workspaceId: ws, userClerkId: id, role: "member", joinedAt: Date.now() });
      }
    });
  }

  it("takes a person's whole footing in any order, never adds anyone, and keeps team names", async () => {
    const ws = await seedWorkspace(ORG);
    await seedSubscription(ORG);
    await seedPeople(ws);
    const v2 = footing(ADA, [DESIGN], 2);
    const v3 = footing(ADA, [DESIGN, SUPPORT].sort(), 3);
    const v4 = accounts(ACCOUNTS_MEMBER_ROLE_CHANGED, { memberId: "mem_1", userId: ADA, role: "admin", previousRole: "member", teams: [SUPPORT], membershipVersion: 4 });
    for (const e of [v3, v2, v4, v3, v2]) expect((await deliver(e)).status).toBe(204);
    expect(await teamsOf(ws, ADA)).toEqual([SUPPORT]);
    // A footing for someone Operate does not hold adds no one.
    await deliver(footing("usr_stranger1", [DESIGN], 1));
    expect(await t.run(async (ctx) => (await ctx.db.query("memberships").collect()).length)).toBe(2);
    // An unreadable list is refused whole, not read as "no teams".
    await deliver(footing(ADA, ["tem_BAD"], 9));
    expect(await teamsOf(ws, ADA)).toEqual([SUPPORT]);

    await deliver(accounts(ACCOUNTS_TEAM_UPDATED, { teamId: DESIGN, name: "Design" }));
    await deliver(accounts(ACCOUNTS_TEAM_DELETED, { teamId: SUPPORT }));
    // A rename delivered after the deletion does not bring it back.
    await deliver(accounts(ACCOUNTS_TEAM_UPDATED, { teamId: SUPPORT, name: "Support" }));
    const names = await t.run(async (ctx) => (await ctx.db.query("admetosTeams").collect()).map((r) => [r.teamId, r.name, r.deletedAt !== undefined]));
    expect(names.sort()).toEqual([[DESIGN, "Design", false], [SUPPORT, "", true]].sort());
  });

  it("a stamped token states the teams, none when the claim is absent; an unstamped one leaves them", async () => {
    const ws = await seedWorkspace(ORG);
    const signIn = (org: Record<string, unknown>) =>
      t
        .withIdentity({ subject: ADA, issuer: ENV.ADMETOS_ISSUER, email: "ada@acme.test", emailVerified: true, name: "Ada", org: { id: ORG, slug: "acme", name: "Acme", role: "member", ...org } })
        .mutation(api.users.ensureCurrent, {});
    await signIn({ membershipVersion: 2, teams: [DESIGN] });
    expect(await teamsOf(ws, ADA)).toEqual([DESIGN]);
    await signIn({});
    expect(await teamsOf(ws, ADA)).toEqual([DESIGN]);
    await signIn({ membershipVersion: 3 });
    expect(await teamsOf(ws, ADA)).toEqual([]);
  });

  it("a call held for a team waits on that team's people: nobody else approves or completes it", async () => {
    const ws = await seedWorkspace(ORG);
    await seedSubscription(ORG);
    await seedPeople(ws);
    await deliver(accounts(ACCOUNTS_TEAM_UPDATED, { teamId: DESIGN, name: "Design" }));
    await deliver(footing(BOB, [DESIGN], 2));
    const held = envelope(GOVERN_CALL_APPROVAL_REQUESTED, {
      handle: HANDLE,
      app: "warehouse",
      tool: "drop_table",
      effect: "destructive",
      argumentsHash: `sha256:${"a".repeat(64)}`,
      requester: { kind: "agent", id: "agt_builder01" },
      approvalsRequired: 1,
      approverTeam: DESIGN,
      expiresAt: "2026-12-08T10:00:00.000Z",
      object: { is: "work", title: "Approve drop_table in warehouse", state: "open" },
    });
    expect((await deliver({ ...held, subject: CALL_URN })).status).toBe(204);
    const task = (await t.run(async (ctx) => (await ctx.db.query("tasks").collect()).find((x) => x.sourceUrn === CALL_URN)))!;
    expect(task).toMatchObject({ requiresApproval: true, approverTeamId: DESIGN });
    expect(task.description).toContain("someone in Design approves");

    const done = await t.run(async (ctx) =>
      (await ctx.db.query("listStatuses").collect()).find((st) => st.listId === task.listId && st.category === "complete")!._id,
    );
    const ada = t.withIdentity({ subject: ADA });
    await expect(ada.mutation(api.tasks.approve, { taskId: task._id })).rejects.toThrow(/Only people in Design/);
    await expect(ada.mutation(api.tasks.update, { taskId: task._id, statusId: done })).rejects.toThrow(/Only people in Design/);
    expect((await t.run(async (ctx) => ctx.db.get(task._id)))!.approvedAt).toBeUndefined();

    await t.withIdentity({ subject: BOB }).mutation(api.tasks.approve, { taskId: task._id });
    expect((await t.run(async (ctx) => ctx.db.get(task._id)))!).toMatchObject({ approvedByClerkId: BOB });
    expect((await events("task.approved")).map((e) => e.actorId)).toEqual([BOB]);
  });

  async function heldForDesign(approvalsRequired: number) {
    const ws = await seedWorkspace(ORG);
    await seedSubscription(ORG);
    await seedPeople(ws);
    await t.run(async (ctx) => {
      await ctx.db.insert("users", { clerkId: CAT, email: `${CAT}@example.com`, name: CAT });
      await ctx.db.insert("memberships", { workspaceId: ws, userClerkId: CAT, role: "member", joinedAt: Date.now() });
    });
    await deliver(footing(BOB, [DESIGN], 2));
    await deliver(footing(CAT, [DESIGN], 2));
    const held = envelope(GOVERN_CALL_APPROVAL_REQUESTED, {
      handle: HANDLE,
      approvalsRequired,
      approverTeam: DESIGN,
      object: { is: "work", title: "Approve drop_table in warehouse", state: "open" },
    });
    expect((await deliver({ ...held, subject: CALL_URN })).status).toBe(204);
    const task = (await t.run(async (ctx) => (await ctx.db.query("tasks").collect()).find((x) => x.sourceUrn === CALL_URN)))!;
    return { ws, task };
  }
  const CAT = "usr_cat000001";
  const reload = (id: Id<"tasks">) => t.run(async (ctx) => ctx.db.get(id));

  it("asks only the approving team: the queue leaves the task out for everyone else", async () => {
    const { task } = await heldForDesign(1);
    const queue = (subject: string) => t.withIdentity({ subject }).query(api.tasks.pendingApprovals, {});
    expect((await queue(BOB)).map((x) => x.taskId)).toEqual([task._id]);
    expect(await queue(ADA)).toEqual([]);
    // Ada joins the team: now she is asked too.
    await deliver(footing(ADA, [DESIGN], 2));
    expect((await queue(ADA)).map((x) => x.taskId)).toEqual([task._id]);
  });

  it("takes back an approval when its giver leaves the team or the workspace", async () => {
    const { task } = await heldForDesign(2);
    await t.withIdentity({ subject: BOB }).mutation(api.tasks.approve, { taskId: task._id });
    expect((await reload(task._id))!.approverIds).toEqual([BOB]);
    // Bob leaves Design: his approval no longer counts, so Cat's alone does not open the gate.
    await deliver(footing(BOB, [], 3));
    expect((await reload(task._id))!.approverIds).toBeUndefined();
    await t.withIdentity({ subject: CAT }).mutation(api.tasks.approve, { taskId: task._id });
    const afterCat = (await reload(task._id))!;
    expect(afterCat.approverIds).toEqual([CAT]);
    expect(afterCat.approvedAt).toBeUndefined();
    // Cat is removed from the workspace: hers goes too.
    await deliver(accounts(ACCOUNTS_MEMBER_REMOVED, { memberId: "mem_c", userId: CAT, reason: "removed", membershipVersion: 3 }));
    expect((await reload(task._id))!.approverIds).toBeUndefined();
    // A footing that keeps the team takes nothing back.
    await deliver(footing(BOB, [DESIGN], 4));
    await t.withIdentity({ subject: BOB }).mutation(api.tasks.approve, { taskId: task._id });
    await deliver(footing(BOB, [DESIGN], 5, "admin"));
    expect((await reload(task._id))!.approverIds).toEqual([BOB]);
  });

  it("hands the task to the admins when Govern escalates it, and asks them only", async () => {
    const { ws, task } = await heldForDesign(2);
    await t.run(async (ctx) => {
      const ada = (await ctx.db.query("memberships").collect()).find((m) => m.workspaceId === ws && m.userClerkId === ADA)!;
      await ctx.db.patch(ada._id, { role: "admin" });
    });
    // Bob, in Design, approved; then Design could no longer reach two people.
    await t.withIdentity({ subject: BOB }).mutation(api.tasks.approve, { taskId: task._id });
    const escalated = (team: string, id = "evt_esc") => ({
      ...envelope(GOVERN_CALL_APPROVAL_ESCALATED, { handle: HANDLE, team, reason: "team_unreachable", needs: [{ count: 2, approvers: ["person"], role: "admin" }] }),
      id,
      subject: CALL_URN,
    });
    // Another team's escalation moves nothing.
    expect(await deliver(escalated(SUPPORT, "evt_other"))).toMatchObject({ status: 204 });
    expect((await reload(task._id))!.approverTeamId).toBe(DESIGN);
    expect((await deliver(escalated(DESIGN))).status).toBe(204);
    const moved = (await reload(task._id))!;
    expect(moved).toMatchObject({ approverRole: "admin" });
    expect(moved.approverTeamId).toBeUndefined();
    // Bob is not an admin: his approval no longer counts, here as at Govern.
    expect(moved.approverIds).toBeUndefined();
    expect(moved.description).toContain("2 admins approve");
    // Cat (in Design, not an admin) can no longer approve; Ada (an admin) is asked and can.
    await expect(t.withIdentity({ subject: CAT }).mutation(api.tasks.approve, { taskId: task._id })).rejects.toThrow(/Only admins/);
    const queue = (subject: string) => t.withIdentity({ subject }).query(api.tasks.pendingApprovals, {});
    expect(await queue(CAT)).toEqual([]);
    expect((await queue(ADA)).map((x) => x.taskId)).toEqual([task._id]);
    await t.withIdentity({ subject: ADA }).mutation(api.tasks.approve, { taskId: task._id });
    expect((await reload(task._id))!.approverIds).toEqual([ADA]);
    // A redelivery under a new id changes nothing.
    expect((await deliver(escalated(DESIGN, "evt_esc2"))).status).toBe(204);
    expect((await reload(task._id))!.approverIds).toEqual([ADA]);
  });

  const asked = () =>
    t.run(async (ctx) =>
      (await ctx.db.query("notifications").collect())
        .filter((n) => n.type === "approval")
        .map((n) => n.userClerkId)
        .sort(),
    );

  it("asks the team when a call is held, and when it is escalated withdraws that and asks the admins", async () => {
    const { ws, task } = await heldForDesign(1);
    // Held for Design: Bob and Cat are asked, Ada (not in Design) is not.
    expect(await asked()).toEqual([BOB, CAT].sort());
    await t.run(async (ctx) => {
      const ada = (await ctx.db.query("memberships").collect()).find((m) => m.workspaceId === ws && m.userClerkId === ADA)!;
      await ctx.db.patch(ada._id, { role: "admin" });
      // Bob has read his; an unrelated notice of his must survive the escalation.
      const bobs = (await ctx.db.query("notifications").collect()).find((n) => n.userClerkId === BOB)!;
      await ctx.db.patch(bobs._id, { readAt: Date.now() });
      await ctx.db.insert("notifications", { userClerkId: BOB, type: "assignment", title: "Someone assigned you a task", href: bobs.href, createdAt: Date.now() });
    });
    const escalated = (id: string) => ({
      ...envelope(GOVERN_CALL_APPROVAL_ESCALATED, { handle: HANDLE, team: DESIGN, reason: "team_unreachable", needs: [{ count: 1, approvers: ["person"], role: "admin" }] }),
      id,
      subject: CALL_URN,
    });
    expect((await deliver(escalated("evt_esc_a"))).status).toBe(204);
    // The admins who must now decide get the notice a held call gives; the team's notices,
    // read or not, are withdrawn, since none of them can give the approval any more.
    expect(await asked()).toEqual([ADA]);
    const bobsLeft = await t.run(async (ctx) => (await ctx.db.query("notifications").collect()).filter((n) => n.userClerkId === BOB).map((n) => n.type));
    expect(bobsLeft).toEqual(["assignment"]);
    const notice = await t.run(async (ctx) => (await ctx.db.query("notifications").collect()).find((n) => n.type === "approval")!);
    expect(notice).toMatchObject({ title: "Govern needs your approval", body: task.title });
    // A redelivery asks nobody again.
    await deliver(escalated("evt_esc_b"));
    expect(await asked()).toEqual([ADA]);
  });

  it("keeps an escalation that arrives before its request, and applies it when the request lands", async () => {
    const ws = await seedWorkspace(ORG);
    await seedSubscription(ORG);
    await seedPeople(ws);
    await t.run(async (ctx) => {
      await ctx.db.insert("users", { clerkId: CAT, email: `${CAT}@example.com`, name: CAT });
      await ctx.db.insert("memberships", { workspaceId: ws, userClerkId: CAT, role: "member", joinedAt: Date.now() });
      const ada = (await ctx.db.query("memberships").collect()).find((m) => m.workspaceId === ws && m.userClerkId === ADA)!;
      await ctx.db.patch(ada._id, { role: "admin" });
    });
    await deliver(footing(BOB, [DESIGN], 2));
    await deliver(footing(CAT, [DESIGN], 2));
    const escalated = {
      ...envelope(GOVERN_CALL_APPROVAL_ESCALATED, { handle: HANDLE, team: DESIGN, reason: "team_unreachable", needs: [{ count: 1, approvers: ["person"], role: "admin" }] }),
      id: "evt_esc_early",
      subject: CALL_URN,
    };
    expect((await deliver(escalated)).status).toBe(204);
    // No task yet: the escalation is kept, not dropped.
    const kept = await t.run(async (ctx) => ctx.db.query("admetosHeldCallOutcomes").collect());
    expect(kept).toHaveLength(1);
    expect(kept[0]).toMatchObject({ workspaceId: ws, sourceUrn: CALL_URN, escalatedFrom: DESIGN });
    expect(kept[0]!.status).toBeUndefined();
    const held = envelope(GOVERN_CALL_APPROVAL_REQUESTED, {
      handle: HANDLE,
      approvalsRequired: 1,
      approverTeam: DESIGN,
      object: { is: "work", title: "Approve drop_table in warehouse", state: "open" },
    });
    expect((await deliver({ ...held, subject: CALL_URN })).status).toBe(204);
    const task = (await t.run(async (ctx) => (await ctx.db.query("tasks").collect()).find((x) => x.sourceUrn === CALL_URN)))!;
    // It ends where in-order delivery would have left it: with the admins, who alone are asked.
    expect(task).toMatchObject({ approverRole: "admin", requiresApproval: true });
    expect(task.approverTeamId).toBeUndefined();
    expect(task.description).toContain("an admin approves");
    expect(await asked()).toEqual([ADA]);
    expect(await t.run(async (ctx) => ctx.db.query("admetosHeldCallOutcomes").collect())).toEqual([]);
    await expect(t.withIdentity({ subject: BOB }).mutation(api.tasks.approve, { taskId: task._id })).rejects.toThrow(/Only admins/);
  });

  it("keeps an early escalation beside an early decision, and the decision wins", async () => {
    const ws = await seedWorkspace(ORG);
    await seedSubscription(ORG);
    await seedPeople(ws);
    await deliver(footing(BOB, [DESIGN], 2));
    await deliver({
      ...envelope(GOVERN_CALL_APPROVAL_ESCALATED, { handle: HANDLE, team: DESIGN, reason: "team_unreachable", needs: [{ count: 1, approvers: ["person"], role: "admin" }] }),
      id: "evt_esc_early2",
      subject: CALL_URN,
    });
    await deliver({ ...envelope(GOVERN_CALL_APPROVAL_DECIDED, { handle: HANDLE, status: "denied" }), id: "evt_dec_early", subject: CALL_URN });
    const kept = await t.run(async (ctx) => ctx.db.query("admetosHeldCallOutcomes").collect());
    expect(kept).toHaveLength(1);
    expect(kept[0]).toMatchObject({ escalatedFrom: DESIGN, status: "denied" });
    const held = envelope(GOVERN_CALL_APPROVAL_REQUESTED, {
      handle: HANDLE,
      approvalsRequired: 1,
      approverTeam: DESIGN,
      object: { is: "work", title: "Approve drop_table in warehouse", state: "open" },
    });
    await deliver({ ...held, subject: CALL_URN });
    const task = (await t.run(async (ctx) => (await ctx.db.query("tasks").collect()).find((x) => x.sourceUrn === CALL_URN)))!;
    expect(task.callApproval).toBe("denied");
    // A decided call asks nobody.
    expect(await asked()).toEqual([]);
  });

  it("subscribes to call_approval.escalated", () => {
    expect(CONSUMED_EVENT_TYPES).toContain(GOVERN_CALL_APPROVAL_ESCALATED);
  });

  it("refuses a held call whose team it cannot read, rather than letting anyone approve", async () => {
    const ws = await seedWorkspace(ORG);
    await seedSubscription(ORG);
    await seedPeople(ws);
    const held = envelope(GOVERN_CALL_APPROVAL_REQUESTED, {
      handle: HANDLE,
      approvalsRequired: 1,
      approverTeam: "design",
      object: { is: "work", title: "Approve drop_table in warehouse", state: "open" },
    });
    expect((await deliver({ ...held, subject: CALL_URN })).status).toBe(204);
    expect(await t.run(async (ctx) => (await ctx.db.query("tasks").collect()).length)).toBe(0);
  });
});
