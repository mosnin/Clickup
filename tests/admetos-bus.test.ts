import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { convexTest } from "convex-test";
import schema from "../convex/schema";
import { emitEvent } from "../convex/events";
import {
  ADMETOS_EVENT_TYPES,
  BusTokenCache,
  REFUSAL_TTL_MS,
  admetosBusConfig,
  buildEnvelope,
  busEventId,
  publishToBus,
  type BusEventRow,
} from "../convex/_admetosBus";
import manifest from "../public/.well-known/admetos-app.json";

// Operate publishes a small set of its events to the Admetos event bus with
// a per-org machine token. Everything here is offline: fetch is a mock.

const modules = import.meta.glob("../convex/**/*.*s");

// Copied field for field from EventEnvelope in @admetos/contracts
// (packages/contracts/src/events.ts and ids.ts). If the contract changes,
// this copy must change with it; that is the point of the test.
const EVENT_TYPE_PATTERN =
  /^com\.admetos\.[a-z][a-z0-9-]*\.[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/;
const EVENT_SOURCE_PATTERN =
  /^adm:\/\/[a-z][a-z0-9-]*(\/[A-Za-z0-9._~-]{1,128})?$/;
const EventEnvelope = z
  .object({
    specversion: z.literal("1.0"),
    id: z.string().min(8).max(128),
    source: z.string().regex(EVENT_SOURCE_PATTERN),
    type: z.string().regex(EVENT_TYPE_PATTERN).max(200),
    time: z.string().datetime({ offset: true }),
    subject: z.string().max(256).optional(),
    datacontenttype: z.literal("application/json").default("application/json"),
    dataschema: z.string().url().optional(),
    data: z.record(z.string(), z.unknown()).optional(),
    dataref: z.string().url().optional(),
    orgid: z.string().min(1).max(128),
    actortype: z.enum(["user", "agent", "system"]),
    actorid: z.string().min(1).max(128),
    traceparent: z
      .string()
      .regex(/^[0-9a-f]{2}-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/)
      .optional(),
    consentid: z.string().max(128).optional(),
    causationid: z.string().max(128).optional(),
  })
  .strict();

const CFG = {
  eventsUrl: "https://events.test",
  issuer: "https://accounts.test",
  clientId: "operate-web",
  clientSecret: "test-secret",
};
const ORG = "org_acme0001";

function row(over: Partial<BusEventRow> = {}): BusEventRow {
  return {
    _id: "k17abcdefghijklmnop" as BusEventRow["_id"],
    type: "task.created",
    scopeType: "workspace",
    scopeId: "ws_1",
    actorType: "user",
    actorId: "usr_ada00001",
    entityId: "task_1",
    entityTitle: "Ship the bus",
    listId: "list_1" as BusEventRow["listId"],
    payload: undefined,
    createdAt: Date.UTC(2026, 11, 7, 12, 0, 0),
    ...over,
  };
}

type Call = { url: string; init: RequestInit };

function mockFetch(
  respond: (url: string, init: RequestInit) => Response | Promise<Response>,
) {
  const calls: Call[] = [];
  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init: init ?? {} });
    return respond(url, init ?? {});
  });
  return { fetch: fn as unknown as typeof fetch, calls };
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

function happy(url: string) {
  if (url.endsWith("/oauth2/token")) {
    return json(200, { access_token: "tok-1", token_type: "Bearer", expires_in: 300 });
  }
  return json(200, { accepted: ["x"] });
}

describe("configuration", () => {
  const full = {
    ADMETOS_EVENTS_URL: "https://events.test/",
    ADMETOS_ISSUER: "https://accounts.test",
    ADMETOS_CLIENT_ID: "operate-web",
    ADMETOS_CLIENT_SECRET: "s",
  };
  it("is inert unless every variable is set", () => {
    expect(admetosBusConfig({})).toBeNull();
    for (const k of Object.keys(full)) {
      expect(admetosBusConfig({ ...full, [k]: undefined })).toBeNull();
    }
    expect(admetosBusConfig(full)?.eventsUrl).toBe("https://events.test");
  });
  it("refuses a plain-http bus that is not local", () => {
    expect(
      admetosBusConfig({ ...full, ADMETOS_EVENTS_URL: "http://events.test" }),
    ).toBeNull();
    expect(
      admetosBusConfig({ ...full, ADMETOS_EVENTS_URL: "http://localhost:8787" }),
    ).not.toBeNull();
  });
});

describe("envelope", () => {
  it("matches the contracts envelope exactly", async () => {
    for (const type of Object.keys(ADMETOS_EVENT_TYPES)) {
      const e = await buildEnvelope(row({ type }), ORG);
      expect(e).not.toBeNull();
      // strict(): no field the contract does not name.
      expect(EventEnvelope.safeParse(e).success).toBe(true);
      expect(e).toMatchObject({
        specversion: "1.0",
        source: "adm://operate",
        type: ADMETOS_EVENT_TYPES[type],
        orgid: ORG,
        // A machine token may only publish as the app itself.
        actortype: "system",
        actorid: "operate",
        datacontenttype: "application/json",
      });
    }
  });

  it("publishes only types the manifest declares, with events:publish", () => {
    const declared = manifest.events.publishes.map((p) => p.type);
    for (const type of Object.values(ADMETOS_EVENT_TYPES)) {
      expect(declared).toContain(type);
      expect(type.startsWith(`com.admetos.${manifest.id}.`)).toBe(true);
    }
    expect(manifest.auth.scopes).toContain("events:publish");
  });

  it("sends nothing for personal scope or unmapped types", async () => {
    expect(await buildEnvelope(row({ scopeType: "user" }), ORG)).toBeNull();
    expect(await buildEnvelope(row({ type: "task.updated" }), ORG)).toBeNull();
  });

  it("carries ids and a task title, never names or comment text", async () => {
    const task = await buildEnvelope(row(), ORG);
    expect(task?.subject).toBe("task_1");
    expect(task?.data).toEqual({
      taskId: "task_1",
      title: "Ship the bus",
      workspaceId: "ws_1",
      listId: "list_1",
      actor: { type: "user", id: "usr_ada00001" },
    });
    const comment = await buildEnvelope(
      row({
        type: "comment.created",
        entityId: "msg_1",
        entityTitle: "Ada's private DM",
        payload: { parentType: "task", parentId: "task_1", snippet: "secret plan" },
      }),
      ORG,
    );
    expect(comment?.data).toEqual({
      commentId: "msg_1",
      parentType: "task",
      parentId: "task_1",
      workspaceId: "ws_1",
      listId: "list_1",
      actor: { type: "user", id: "usr_ada00001" },
    });
    expect(JSON.stringify(comment)).not.toContain("secret plan");
    expect(JSON.stringify(comment)).not.toContain("private DM");
  });

  it("derives a stable, time-sortable id so retries are idempotent", async () => {
    const a = await busEventId(1000, "evt_a");
    expect(a).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(await busEventId(1000, "evt_a")).toBe(a);
    expect(await busEventId(1000, "evt_b")).not.toBe(a);
    expect((await busEventId(2000, "evt_a")) > a).toBe(true);
  });
});

describe("publishing", () => {
  it("mints a bus machine token for the org, then posts the envelope", async () => {
    const env = (await buildEnvelope(row(), ORG))!;
    const m = mockFetch(happy);
    const out = await publishToBus(env, CFG, {
      fetch: m.fetch,
      now: () => 0,
      cache: new BusTokenCache(),
    });
    expect(out).toEqual({ kind: "published" });
    expect(m.calls).toHaveLength(2);

    const [token, bus] = m.calls;
    expect(token.url).toBe("https://accounts.test/oauth2/token");
    const form = new URLSearchParams(String(token.init.body));
    expect(Object.fromEntries(form)).toEqual({
      grant_type: "client_credentials",
      org: ORG,
      resource: "urn:admetos:events",
      scope: "events:publish",
    });
    const headers = token.init.headers as Record<string, string>;
    expect(headers.authorization).toBe(`Basic ${btoa("operate-web:test-secret")}`);

    expect(bus.url).toBe("https://events.test/v1/events");
    expect((bus.init.headers as Record<string, string>).authorization).toBe(
      "Bearer tok-1",
    );
    expect(JSON.parse(String(bus.init.body))).toEqual({ events: [env] });
  });

  it("reuses the token until 30 seconds before it expires", async () => {
    const env = (await buildEnvelope(row(), ORG))!;
    const m = mockFetch(happy);
    const cache = new BusTokenCache();
    let now = 0;
    const deps = { fetch: m.fetch, now: () => now, cache };
    await publishToBus(env, CFG, deps);
    now = 269_000;
    await publishToBus(env, CFG, deps);
    expect(m.calls.filter((c) => c.url.endsWith("/oauth2/token"))).toHaveLength(1);
    now = 271_000;
    await publishToBus(env, CFG, deps);
    expect(m.calls.filter((c) => c.url.endsWith("/oauth2/token"))).toHaveLength(2);
  });

  it("drops on an installation refusal and does not ask again right away", async () => {
    const env = (await buildEnvelope(row(), ORG))!;
    const m = mockFetch(() => json(400, { error: "invalid_grant" }));
    const cache = new BusTokenCache();
    let now = 0;
    const deps = { fetch: m.fetch, now: () => now, cache };
    expect(await publishToBus(env, CFG, deps)).toEqual({
      kind: "dropped",
      reason: "installation refused: invalid_grant",
    });
    expect((await publishToBus(env, CFG, deps)).kind).toBe("dropped");
    expect(m.calls).toHaveLength(1);
    now = REFUSAL_TTL_MS + 1;
    await publishToBus(env, CFG, deps);
    expect(m.calls).toHaveLength(2);
  });

  it("retries outages and gives up on refusals", async () => {
    const env = (await buildEnvelope(row(), ORG))!;
    const run = async (respond: (url: string) => Response) =>
      publishToBus(env, CFG, {
        fetch: mockFetch(respond).fetch,
        now: () => 0,
        cache: new BusTokenCache(),
      });
    const bus = (status: number) => (url: string) =>
      url.endsWith("/oauth2/token") ? happy(url) : json(status, { error: "x" });

    expect((await run(() => json(503, {}))).kind).toBe("retry");
    expect((await run(bus(500))).kind).toBe("retry");
    expect((await run(bus(429))).kind).toBe("retry");
    expect((await run(bus(400))).kind).toBe("dropped");
    expect((await run(bus(403))).kind).toBe("dropped");
    expect(
      (
        await publishToBus(env, CFG, {
          fetch: (async () => {
            throw new TypeError("network down");
          }) as unknown as typeof fetch,
          now: () => 0,
          cache: new BusTokenCache(),
        })
      ).kind,
    ).toBe("retry");
  });

  it("forgets a token the bus rejects", async () => {
    const env = (await buildEnvelope(row(), ORG))!;
    let busStatus = 401;
    const m = mockFetch((url) =>
      url.endsWith("/oauth2/token") ? happy(url) : json(busStatus, {}),
    );
    const deps = { fetch: m.fetch, now: () => 0, cache: new BusTokenCache() };
    expect((await publishToBus(env, CFG, deps)).kind).toBe("retry");
    busStatus = 200;
    expect((await publishToBus(env, CFG, deps)).kind).toBe("published");
    expect(m.calls.filter((c) => c.url.endsWith("/oauth2/token"))).toHaveLength(2);
  });
});

describe("emitEvent scheduling", () => {
  const keys = [
    "ADMETOS_EVENTS_URL",
    "ADMETOS_ISSUER",
    "ADMETOS_CLIENT_ID",
    "ADMETOS_CLIENT_SECRET",
  ] as const;
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  afterEach(() => {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });
  function configure() {
    process.env.ADMETOS_EVENTS_URL = "https://events.test";
    process.env.ADMETOS_ISSUER = "https://accounts.test";
    process.env.ADMETOS_CLIENT_ID = "operate-web";
    process.env.ADMETOS_CLIENT_SECRET = "test-secret";
  }

  async function scheduled(opts: {
    orgId?: string;
    type?: string;
    personal?: boolean;
  }) {
    const t = convexTest(schema, modules);
    return t.run(async (ctx) => {
      const ws = await ctx.db.insert("workspaces", {
        name: "Acme",
        slug: "acme",
        ownerClerkId: "usr_owner001",
        createdAt: 0,
        ...(opts.orgId ? { admetosOrgId: opts.orgId } : {}),
      });
      await emitEvent(ctx, {
        scopeType: opts.personal ? "user" : "workspace",
        scopeId: opts.personal ? "usr_owner001" : ws,
        type: opts.type ?? "task.created",
        actor: { type: "user", id: "usr_owner001", name: "Owner" },
        entityType: "task",
        entityId: "task_1",
        entityTitle: "A task",
      });
      const fns = await ctx.db.system.query("_scheduled_functions").collect();
      return fns
        .filter((f) => f.name.startsWith("admetosBus"))
        .map((f) => f.args[0] as { orgId: string; attempt: number });
    });
  }

  it("schedules nothing while the bus is unconfigured", async () => {
    expect(await scheduled({ orgId: ORG })).toEqual([]);
  });

  it("schedules a publish for an org-mirrored workspace once configured", async () => {
    configure();
    const jobs = await scheduled({ orgId: ORG });
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ orgId: ORG, attempt: 0 });
  });

  it("skips workspaces with no org, personal scope and unmapped types", async () => {
    configure();
    expect(await scheduled({})).toEqual([]);
    expect(await scheduled({ orgId: ORG, personal: true })).toEqual([]);
    expect(await scheduled({ orgId: ORG, type: "task.updated" })).toEqual([]);
  });
});
