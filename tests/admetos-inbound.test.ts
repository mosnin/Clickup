import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { convexTest } from "convex-test";
import schema from "../convex/schema";
import { internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import {
  CONSUMED_EVENT_TYPES,
  GOVERN_AGENT_DELETED,
  GOVERN_AGENT_STATUS_CHANGED,
  admetosConsumerConfig,
  checkSignature,
  openSecret,
  sealSecret,
  secretAad,
  signWebhook,
} from "../convex/_admetosInbound";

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
    expect(r).toMatchObject({ ok: true, created: ["sub_new1", "sub_new2"] });

    const token = calls.find((c) => c.url.endsWith("/oauth2/token"))!;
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
    expect(rows).toHaveLength(2);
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
