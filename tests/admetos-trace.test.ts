import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { convexTest } from "convex-test";
import schema from "../convex/schema";
import { api, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { sha256Hex } from "../convex/_agentAuth";
import {
  GOVERN_AGENT_STATUS_CHANGED,
  PODIUM_ACTION_ITEM_CREATED,
  sealSecret,
  secretAad,
  signWebhook,
} from "../convex/_admetosInbound";
import { withTrace } from "../convex/_admetosTrace";

// A request from Admetos continues its trace into what it makes Operate
// publish. A bus delivery to /admetos/events, or an MCP call (whose route
// hands Convex the trace on the credential, tests/admetos-trace-mcp.test.ts),
// leaves its trace id on the scheduled publish, and the publish's calls to
// Admetos send that trace in `traceparent`. Offline: deliveries are signed
// as the bus signs them, and the bus and token endpoint are a stub.

const modules = import.meta.glob("../convex/**/*.*s");

const KEY = new Uint8Array(32).fill(7);
const ENV = {
  ADMETOS_EVENTS_URL: "https://events.test",
  ADMETOS_ISSUER: "https://accounts.test",
  ADMETOS_CLIENT_ID: "operate-web",
  ADMETOS_CLIENT_SECRET: "test-secret",
  ADMETOS_WEBHOOK_SECRET_KEY: btoa(String.fromCharCode(...KEY)),
  ADMETOS_EVENTS_WEBHOOK_URL: "https://operate.convex.site/admetos/events",
};
const saved = Object.fromEntries(Object.keys(ENV).map((k) => [k, process.env[k]]));
afterAll(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

const ORG = "org_acme0001";
const SECRET = "whsec_trace";
const INCOMING = "4bf92f3577b34da6a3ce929d0e0e4736";
const VALID = `00-${INCOMING}-00f067aa0ba902b7-01`;

let t: ReturnType<typeof convexTest>;
let lines: string[];
let outbound: { url: string; traceparent: string | null }[];
let busStatus: number;
let n = 0;

beforeEach(() => {
  Object.assign(process.env, ENV);
  // Scheduled functions run only when a test runs them.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  t = convexTest(schema, modules);
  lines = [];
  outbound = [];
  busStatus = 202;
  vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => {
    lines.push(a.map(String).join(" "));
  });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      outbound.push({ url, traceparent: headers.get("traceparent") });
      if (url === `${ENV.ADMETOS_ISSUER}/oauth2/token`) {
        return Response.json({ access_token: `machine-${++n}`, expires_in: 300 });
      }
      if (url === `${ENV.ADMETOS_EVENTS_URL}/v1/events`) {
        return new Response(null, { status: busStatus });
      }
      throw new Error(`unexpected fetch ${url}`);
    }),
  );
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** A workspace mirroring ORG, with a list, an agent, and a member. */
async function seed() {
  return await t.run(async (ctx) => {
    const now = Date.now();
    const workspaceId = await ctx.db.insert("workspaces", {
      name: "Acme",
      slug: "acme",
      ownerClerkId: "usr_ada",
      createdAt: now,
      admetosOrgId: ORG,
    });
    await ctx.db.insert("users", { clerkId: "usr_ada", email: "ada@example.com", name: "Ada" });
    await ctx.db.insert("memberships", {
      workspaceId,
      userClerkId: "usr_ada",
      role: "owner",
      joinedAt: now,
    });
    const spaceId = await ctx.db.insert("spaces", {
      name: "HQ",
      parentType: "workspace",
      parentId: workspaceId,
      position: 0,
      createdAt: now,
    });
    const listId = await ctx.db.insert("lists", {
      name: "Inbox",
      parentType: "space",
      parentId: spaceId,
      position: 0,
      createdAt: now,
    });
    await ctx.db.insert("listStatuses", {
      listId,
      name: "To Do",
      color: "#aaa",
      category: "open",
      position: 0,
      createdAt: now,
    });
    const agentId = await ctx.db.insert("agents", {
      name: "Scout",
      parentType: "workspace",
      parentId: workspaceId,
      status: "active",
      role: "member",
      admetosAgentId: "agt_scout0001",
      createdByClerkId: "admetos-agent:agt_scout0001",
      createdAt: now,
    });
    const sealed = await sealSecret(KEY, SECRET, secretAad(ORG, "sub_trace"));
    await ctx.db.insert("admetosSubscriptions", {
      orgId: ORG,
      subscriptionId: "sub_trace",
      filter: PODIUM_ACTION_ITEM_CREATED,
      endpoint: ENV.ADMETOS_EVENTS_WEBHOOK_URL,
      sealedSecret: sealed,
      createdAt: now,
    });
    return { workspaceId, listId, agentId };
  });
}

function actionItem(id = `01JTRACE${String(++n).padStart(18, "0")}`) {
  return {
    specversion: "1.0",
    id,
    source: "adm://podium",
    type: PODIUM_ACTION_ITEM_CREATED,
    time: new Date().toISOString(),
    subject: `urn:admetos:podium:action_item:ai_${id}`,
    datacontenttype: "application/json",
    data: {
      object: { is: "work", title: "Send Acme the deck", state: "open" },
      links: [{ rel: "from", urn: "urn:admetos:podium:call:call_1", is: "meeting" }],
    },
    orgid: ORG,
    actortype: "system",
    actorid: "podium",
  };
}

async function deliver(body: unknown, traceparent?: string, secret = SECRET) {
  const raw = JSON.stringify(body);
  return await t.fetch("/admetos/events", {
    method: "POST",
    headers: {
      "content-type": "application/cloudevents+json",
      "admetos-signature": await signWebhook(secret, raw),
      ...(traceparent !== undefined ? { traceparent } : {}),
    },
    body: raw,
  });
}

type PublishArgs = {
  outboxId: Id<"admetosOutbox">;
  agent?: { id: string; token: string; expiresAt: number };
};

/** The scheduled first attempts, each with the trace its outbox row keeps. */
async function pendingPublishes(): Promise<(PublishArgs & { traceId?: string })[]> {
  return t.run(async (ctx) => {
    const jobs = (await ctx.db.system.query("_scheduled_functions").collect())
      .filter((f) => f.name.startsWith("admetosBus") && f.state.kind === "pending")
      .map((f) => f.args[0] as PublishArgs);
    return Promise.all(
      jobs.map(async (j) => {
        const row = await ctx.db.get(j.outboxId);
        return { ...j, ...(row?.traceId ? { traceId: row.traceId } : {}) };
      }),
    );
  });
}

/** The first attempt, with only the arguments the scheduler holds. */
const firstAttempt = ({ outboxId, agent }: PublishArgs) => ({ outboxId, ...(agent ? { agent } : {}) });

const inboundLines = () => lines.filter((l) => l.includes(" /admetos/events "));
const traceOf = (tp: string | null) => tp?.split("-")[1];

describe("a delivery from the bus", () => {
  it("continues a valid trace: logs it, and the task it creates publishes on it", async () => {
    await seed();
    const res = await deliver(actionItem(), VALID);
    expect(res.status).toBe(204);
    expect(inboundLines()).toEqual([`admetos: POST /admetos/events trace=${INCOMING} -> 204`]);

    const jobs = await pendingPublishes();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.traceId).toBe(INCOMING);

    await t.action(internal.admetosBus.publish, firstAttempt(jobs[0]!));
    // The token mint and the publish, both on the delivery's trace, each
    // in its own span.
    expect(outbound.map((o) => o.url)).toEqual([
      `${ENV.ADMETOS_ISSUER}/oauth2/token`,
      `${ENV.ADMETOS_EVENTS_URL}/v1/events`,
    ]);
    for (const o of outbound) expect(traceOf(o.traceparent)).toBe(INCOMING);
    expect(new Set(outbound.map((o) => o.traceparent)).size).toBe(2);
    expect(lines).toContain(`admetos: POST /v1/events trace=${INCOMING} -> 202`);
  });

  it("starts a new trace when the bus sent none, or one that is malformed, and publishes on that", async () => {
    await seed();
    for (const header of [undefined, `00-${INCOMING}-${"0".repeat(16)}-01`]) {
      lines = [];
      await deliver(actionItem(), header);
      const [line] = inboundLines();
      const traceId = /trace=([0-9a-f]{32}) -> 204$/.exec(line ?? "")?.[1];
      expect(traceId).toBeDefined();
      expect(traceId).not.toBe(INCOMING);
      const jobs = await pendingPublishes();
      expect(jobs.at(-1)!.traceId).toBe(traceId);
    }
  });

  it("logs a refused delivery on its trace too, and schedules nothing", async () => {
    await seed();
    const res = await deliver(actionItem(), VALID, "whsec_wrong");
    expect(res.status).toBe(401);
    expect(inboundLines()).toEqual([`admetos: POST /admetos/events trace=${INCOMING} -> 401`]);
    expect(await pendingPublishes()).toEqual([]);
  });

  it("keeps the trace on a retry after an outage", async () => {
    await seed();
    await deliver(actionItem(), VALID);
    busStatus = 503;
    const [job] = await pendingPublishes();
    await t.action(internal.admetosBus.publish, firstAttempt(job!));
    const row = await t.run((ctx) => ctx.db.get(job!.outboxId));
    expect(row).toMatchObject({ status: "pending", attempts: 1, traceId: INCOMING });
    // The drain retries it once due, on the same trace.
    outbound = [];
    busStatus = 202;
    await t.run((ctx) => ctx.db.patch(job!.outboxId, { nextAttemptAt: Date.now() - 1 }));
    await t.action(internal.admetosBus.drain, {});
    expect(outbound.length).toBeGreaterThan(0);
    for (const o of outbound) expect(traceOf(o.traceparent)).toBe(INCOMING);
    expect(await t.run((ctx) => ctx.db.get(job!.outboxId))).toMatchObject({ status: "sent" });
  });

  it("an event that causes no publish carries nothing", async () => {
    await seed();
    const res = await deliver(
      {
        ...actionItem(),
        source: "adm://govern",
        type: GOVERN_AGENT_STATUS_CHANGED,
        subject: "agt_other",
        data: { agentId: "agt_other", status: "active", previousStatus: "paused" },
        actorid: "govern",
      },
      VALID,
    );
    expect(res.status).toBe(204);
    expect(await pendingPublishes()).toEqual([]);
  });
});

describe("an MCP call's trace, on the credential", () => {
  it("an Operate key's write publishes on the call's trace", async () => {
    const { agentId, listId } = await seed();
    const key = "cua_trace_key_scout";
    await t.run((ctx) =>
      ctx.db.insert("agentKeys", {
        agentId,
        keyHash: sha256Hex(key),
        keyPrefix: key.slice(0, 12),
        createdAt: Date.now(),
      }),
    );
    await t.mutation(api.agentApi.createTask, {
      apiKey: withTrace(key, INCOMING),
      listId,
      title: "Traced",
    });
    const jobs = await pendingPublishes();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.traceId).toBe(INCOMING);

    // Without one, nothing is carried and the publish starts its own.
    await t.mutation(api.agentApi.createTask, { apiKey: key, listId, title: "Plain" });
    const plain = (await pendingPublishes()).filter((j) => j.traceId === undefined);
    expect(plain).toHaveLength(1);
    await t.action(internal.admetosBus.publish, firstAttempt(plain[0]!));
    expect(traceOf(outbound.at(-1)!.traceparent)).toMatch(/^[0-9a-f]{32}$/);
    expect(traceOf(outbound.at(-1)!.traceparent)).not.toBe(INCOMING);
  });

  it("an Admetos agent token still proves the agent: the bare token, never the trace", async () => {
    const { agentId, listId } = await seed();
    const token = "eyJ.admetos-agent-token.sig";
    await t.run((ctx) =>
      ctx.db.insert("admetosAgentTokens", {
        tokenHash: sha256Hex(token),
        agentId,
        scopes: ["context:read", "context:write"],
        expiresAt: Date.now() + 300_000,
        createdAt: Date.now(),
      }),
    );
    await t.mutation(api.agentApi.createTask, {
      apiKey: withTrace(token, INCOMING),
      listId,
      title: "As the agent",
    });
    const [job] = await pendingPublishes();
    expect(job!.traceId).toBe(INCOMING);
    expect(job!.agent?.token).toBe(token);
  });

  it("a person's token carries it the same way", async () => {
    const { workspaceId, listId } = await seed();
    const token = "eyJ.admetos-person-token.sig";
    await t.run((ctx) =>
      ctx.db.insert("admetosPersonTokens", {
        tokenHash: sha256Hex(token),
        userClerkId: "usr_ada",
        workspaceId,
        scopes: ["context:read", "context:write"],
        expiresAt: Date.now() + 300_000,
        createdAt: Date.now(),
      }),
    );
    await t.mutation(api.admetosPeople.createTask, {
      token: withTrace(token, INCOMING),
      listId,
      title: "From my client",
    });
    const [job] = await pendingPublishes();
    expect(job!.traceId).toBe(INCOMING);
  });

  it("a credential with a forged suffix is not a credential", async () => {
    const { agentId, listId } = await seed();
    const key = "cua_trace_key_forged";
    await t.run((ctx) =>
      ctx.db.insert("agentKeys", {
        agentId,
        keyHash: sha256Hex(key),
        keyPrefix: key.slice(0, 12),
        createdAt: Date.now(),
      }),
    );
    await expect(
      t.mutation(api.agentApi.createTask, {
        apiKey: `${key} trace=not-a-trace`,
        listId,
        title: "No",
      }),
    ).rejects.toThrow(/Invalid API key/);
  });
});
