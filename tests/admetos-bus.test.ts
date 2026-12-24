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
  agentHealth,
  buildEnvelope,
  busEventId,
  publishToBus,
  type BusEventRow,
} from "../convex/_admetosBus";
import { OPERATE_OBJECTS } from "../convex/_admetosObjects";
import { expectationClaim, expectationVerdict } from "../convex/_admetosClaims";
import manifest from "../public/.well-known/admetos-app.json";
import { internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { seedDefaultStatuses } from "../convex/listStatuses";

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

// Copied field for field from objects.ts in @admetos/contracts: the URN,
// the Link and the ObjectCard kinds Operate sends, and EventObjectData.
const OBJECT_URN_PATTERN =
  /^urn:admetos:([a-z][a-z0-9-]*[a-z0-9]):([a-z][a-z0-9_]{0,39}):([A-Za-z0-9._~-]{1,128})$/;
const UniversalKind = z.enum([
  "person",
  "organization",
  "agent",
  "work",
  "document",
  "thread",
  "message",
  "meeting",
  "run",
  "file",
  "claim",
]);
const ObjectUrn = z.string().max(256).regex(OBJECT_URN_PATTERN);
const Ref = z.object({
  urn: ObjectUrn,
  is: UniversalKind.optional(),
  title: z.string().max(200).optional(),
});
const Link = Ref.extend({
  rel: z.enum(["from", "about", "part_of", "blocks", "mentions", "result_of", "same_as"]),
});
const isoTime = z.string().datetime({ offset: true });
const ObjectCard = z.discriminatedUnion("is", [
  z.object({ is: z.literal("person"), title: z.string().max(200), email: z.string().email().max(254).optional(), org: z.string().max(200).optional(), organization: Ref.optional() }),
  z.object({ is: z.literal("organization"), title: z.string().max(200), domain: z.string().max(253).optional() }),
  z.object({
    is: z.literal("agent"),
    title: z.string().max(200),
    status: z.enum(["active", "paused", "stopped"]).optional(),
    health: z.enum(["ok", "degraded", "failing", "unknown"]).optional(),
    lastActiveAt: isoTime.optional(),
    platform: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/).optional(),
    owner: Ref.optional(),
    spend: z
      .object({
        period: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
        micros: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
        currency: z.string().regex(/^(credits|[A-Z]{3})$/),
      })
      .optional(),
  }),
  z.object({
    is: z.literal("work"),
    title: z.string().max(200),
    state: z.enum(["open", "active", "done", "canceled"]),
    due: isoTime.optional(),
    assignee: Ref.optional(),
  }),
  z.object({ is: z.literal("document"), title: z.string().max(200), excerpt: z.string().max(500).optional() }),
  z.object({ is: z.literal("thread"), title: z.string().max(200) }),
  z.object({ is: z.literal("message"), title: z.string().max(200), author: Ref.optional(), at: isoTime.optional() }),
  z.object({ is: z.literal("meeting"), title: z.string().max(200), starts: isoTime.optional(), ends: isoTime.optional() }),
  z.object({ is: z.literal("run"), title: z.string().max(200), state: z.enum(["queued", "running", "succeeded", "failed", "canceled"]) }),
  z.object({ is: z.literal("file"), title: z.string().max(200), mediaType: z.string().max(100).optional(), bytes: z.number().int().nonnegative().optional() }),
  z
    .object({ is: z.literal("claim"), title: z.string().max(200), state: z.enum(["open", "graded"]), due: isoTime.optional(), outcome: z.enum(["met", "missed", "refuted", "unevaluable"]).optional() })
    .refine((c) => (c.state === "graded") === (c.outcome !== undefined)),
]);
const EventObjectData = z.object({
  object: ObjectCard.optional(),
  links: z.array(Link).max(20).optional(),
});
const ObjectDeclaration = z.object({
  kind: z.string().regex(/^[a-z][a-z0-9_]{0,39}$/),
  is: UniversalKind,
  url: z
    .string()
    .url()
    .max(300)
    .refine((u) => u.startsWith("https://") && u.split("{id}").length === 2),
  description: z.string().max(200).optional(),
});

/** Every envelope Operate sends, checked against the contract copies. */
function expectContract(e: unknown) {
  expect(EventEnvelope.safeParse(e).success).toBe(true);
  const env = e as { subject?: string; data?: Record<string, unknown> };
  expect(ObjectUrn.safeParse(env.subject).success).toBe(true);
  const shared = EventObjectData.safeParse({
    object: env.data?.object,
    links: env.data?.links,
  });
  expect(shared.error?.issues ?? []).toEqual([]);
  expect(env.data?.object).toBeDefined();
}

// A claim and its verdict as planExpect and gradeDue store them
// (convex/_admetosClaims.ts); their own contract is checked by the vendored
// kit in admetos-claims.test.ts.
const CLAIM = expectationClaim({
  decisionId: "pn_decision1",
  admetosAgentId: "agt_ada_claims01",
  direction: "down",
  target: undefined,
  baseline: 4,
  madeAt: Date.UTC(2026, 11, 1),
  dueAt: Date.UTC(2026, 11, 7),
})!;
const CLAIM_PAYLOADS: Record<string, unknown> = {
  "claim.made": { decisionId: "pn_decision1", claim: CLAIM },
  "claim.graded": {
    decisionId: "pn_decision1",
    claim: CLAIM,
    verdict: expectationVerdict(CLAIM, "met", 2, Date.UTC(2026, 11, 7, 12)),
  },
};

const DECIDED_PAYLOAD = {
  decision: "Ship it on Tuesday",
  decisionId: "pn_decision1",
  questionId: "pn_question1",
};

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

const PROCESS_PAYLOAD = {
  processId: "proc_1",
  steps: 2,
  sourceUrn: "urn:admetos:pipes:system:sys_1",
  sourceVersion: "3",
};

describe("envelope", () => {
  it("matches the contracts envelope exactly", async () => {
    for (const type of Object.keys(ADMETOS_EVENT_TYPES)) {
      const e = await buildEnvelope(
        row({
          type,
          ...(type === "question.decided"
            ? { entityId: "proj_1", payload: DECIDED_PAYLOAD }
            : type === "comment.created"
              ? { entityId: "msg_1", payload: { parentType: "task", parentId: "task_1" } }
              : type in CLAIM_PAYLOADS
                ? { entityId: "proj_1", actorType: "agent", actorId: "agent_1", payload: CLAIM_PAYLOADS[type] }
                : type.startsWith("process_instance.")
                  ? { entityId: "run_1", entityTitle: "Month-end close", payload: PROCESS_PAYLOAD }
                  : {}),
        }),
        ORG,
      );
      expect(e).not.toBeNull();
      // strict(): no field the contract does not name.
      expectContract(e);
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
    expect(task?.subject).toBe("urn:admetos:operate:task:task_1");
    expect(task?.data).toEqual({
      taskId: "task_1",
      title: "Ship the bus",
      workspaceId: "ws_1",
      listId: "list_1",
      actor: { type: "user", id: "usr_ada00001" },
      object: { is: "work", title: "Ship the bus", state: "open" },
    });
    const comment = await buildEnvelope(
      row({
        type: "comment.created",
        entityId: "msg_1",
        entityTitle: "Ada's private DM",
        payload: { parentType: "task", parentId: "task_1", snippet: "secret plan" },
      }),
      ORG,
      { parentTaskTitle: "Ship the bus" },
    );
    expect(comment?.subject).toBe("urn:admetos:operate:comment:msg_1");
    expect(comment?.data).toEqual({
      commentId: "msg_1",
      parentType: "task",
      parentId: "task_1",
      workspaceId: "ws_1",
      listId: "list_1",
      actor: { type: "user", id: "usr_ada00001" },
      object: { is: "message", title: "Comment", at: "2026-12-07T12:00:00.000Z" },
      links: [
        {
          rel: "part_of",
          urn: "urn:admetos:operate:task:task_1",
          is: "work",
          title: "Ship the bus",
        },
      ],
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

describe("shared model: subject, card, links", () => {
  it("maps every status category to a work state", async () => {
    const cases = [
      ["open", "open"],
      ["in_progress", "active"],
      ["complete", "done"],
      ["closed", "canceled"],
    ] as const;
    for (const [category, state] of cases) {
      const e = await buildEnvelope(row(), ORG, { task: { category } });
      expect((e?.data?.object as { state: string }).state).toBe(state);
    }
    // A completed event says done even if the task was reopened since.
    const reopened = await buildEnvelope(row({ type: "task.completed" }), ORG, {
      task: { category: "open" },
    });
    expect((reopened?.data?.object as { state: string }).state).toBe("done");
  });

  it("carries due, an agent assignee by urn, and the project the task is part of", async () => {
    const e = await buildEnvelope(row(), ORG, {
      task: {
        category: "in_progress",
        dueDate: Date.UTC(2026, 11, 24),
        projectId: "proj_1",
        agentAssigneeId: "agent_1",
      },
    });
    expectContract(e);
    expect(e?.data?.object).toEqual({
      is: "work",
      title: "Ship the bus",
      state: "active",
      due: "2026-12-24T00:00:00.000Z",
      assignee: { urn: "urn:admetos:operate:agent:agent_1", is: "agent" },
    });
    expect(e?.data?.links).toEqual([
      { rel: "part_of", urn: "urn:admetos:operate:project:proj_1", is: "work" },
    ]);
  });

  it("republishes where a task came from, without the call's title", async () => {
    const e = await buildEnvelope(row(), ORG, {
      task: {
        category: "open",
        sourceLinks: [
          { rel: "from", urn: "urn:admetos:podium:action_item:ai_1", is: "work", title: "Send the deck" },
          { rel: "from", urn: "urn:admetos:podium:call:call_1", is: "meeting", title: "Board call with Acme" },
          { rel: "nonsense", urn: "not a urn" },
        ],
      },
    });
    expectContract(e);
    expect(e?.data?.links).toEqual([
      { rel: "from", urn: "urn:admetos:podium:action_item:ai_1", is: "work", title: "Send the deck" },
      { rel: "from", urn: "urn:admetos:podium:call:call_1", is: "meeting" },
    ]);
    expect(JSON.stringify(e)).not.toContain("Board call");
  });

  it("a decision is about its question and part of its project, with no text", async () => {
    const e = await buildEnvelope(
      row({ type: "question.decided", entityId: "proj_1", payload: DECIDED_PAYLOAD }),
      ORG,
    );
    expectContract(e);
    expect(e?.type).toBe("com.admetos.operate.question.decided");
    expect(e?.subject).toBe("urn:admetos:operate:decision:pn_decision1");
    expect(e?.data?.object).toEqual({ is: "document", title: "Decision" });
    expect(e?.data?.links).toEqual([
      { rel: "about", urn: "urn:admetos:operate:question:pn_question1", is: "thread" },
      { rel: "part_of", urn: "urn:admetos:operate:project:proj_1", is: "work" },
    ]);
    expect(JSON.stringify(e)).not.toContain("Ship it on Tuesday");
    // A decision event that does not name its nodes is not sent.
    expect(
      await buildEnvelope(row({ type: "question.decided", payload: {} }), ORG),
    ).toBeNull();
  });

  it("an agent's comment names the agent by urn; a person's names nobody", async () => {
    const byAgent = await buildEnvelope(
      row({
        type: "comment.created",
        entityId: "msg_2",
        actorType: "agent",
        actorId: "agent_1",
        payload: { parentType: "channel", parentId: "chan_1" },
      }),
      ORG,
    );
    expectContract(byAgent);
    expect(byAgent?.data?.object).toMatchObject({
      author: { urn: "urn:admetos:operate:agent:agent_1", is: "agent" },
    });
    expect(byAgent?.data?.links).toEqual([
      { rel: "part_of", urn: "urn:admetos:operate:channel:chan_1", is: "thread" },
    ]);
  });

  it("declares every noun it names, on its own host, as the contract requires", () => {
    const objects = (manifest as { objects: unknown[] }).objects;
    const host = new URL(manifest.homepage).host;
    const kinds = new Map<string, string>();
    for (const o of objects) {
      const d = ObjectDeclaration.parse(o);
      expect(new URL(d.url.replace("{id}", "x")).host).toBe(host);
      kinds.set(d.kind, d.is);
    }
    expect(Object.fromEntries(kinds)).toEqual(OPERATE_OBJECTS);
  });

  it("reads the card from the live task when the action publishes", async () => {
    const t = convexTest(schema, modules);
    const eventId = await t.run(async (ctx) => {
      const ws = await ctx.db.insert("workspaces", {
        name: "Acme",
        slug: "acme",
        ownerClerkId: "usr_owner001",
        createdAt: 0,
      });
      const space = await ctx.db.insert("spaces", {
        name: "HQ",
        parentType: "workspace",
        parentId: ws,
        position: 0,
        createdAt: 0,
      });
      const project = await ctx.db.insert("projects", {
        name: "Launch",
        spaceId: space,
        position: 0,
        createdAt: 0,
      });
      const list = await ctx.db.insert("lists", {
        name: "Board",
        parentType: "project",
        parentId: project,
        position: 0,
        createdAt: 0,
      });
      const [, doing] = await seedDefaultStatuses(ctx, list);
      const agent = await ctx.db.insert("agents", {
        name: "bot",
        parentType: "workspace",
        parentId: ws,
        status: "active",
        createdByClerkId: "usr_owner001",
        createdAt: 0,
      });
      const task = await ctx.db.insert("tasks", {
        listId: list,
        title: "Write the launch post",
        statusId: doing,
        dueDate: Date.UTC(2026, 11, 24),
        assigneeClerkIds: [agent],
        createdByClerkId: "usr_owner001",
        position: 0,
        createdAt: 0,
      });
      return await ctx.db.insert("events", {
        scopeType: "workspace",
        scopeId: ws,
        type: "task.created",
        actorType: "user",
        actorId: "usr_owner001",
        actorName: "Owner",
        entityType: "task",
        entityId: task,
        entityTitle: "Write the launch post",
        listId: list,
        createdAt: Date.UTC(2026, 11, 7),
      });
    });
    const found = await t.query(internal.admetosBus._event, { eventId });
    const e = await buildEnvelope(found!.event, ORG, found!.facts);
    expectContract(e);
    expect(e?.data?.object).toMatchObject({ state: "active", due: "2026-12-24T00:00:00.000Z" });
    expect((e?.data?.object as { assignee?: { urn: string } }).assignee?.urn).toMatch(
      /^urn:admetos:operate:agent:/,
    );
    expect((e?.data?.links as { rel: string; urn: string }[])[0]).toMatchObject({
      rel: "part_of",
      is: "work",
    });
    expect(JSON.stringify(e)).not.toContain("Launch");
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

  it("carries one trace across the token mint and the publish, and logs it", async () => {
    const env = (await buildEnvelope(row(), ORG))!;
    const m = mockFetch(happy);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await publishToBus(env, CFG, {
        fetch: m.fetch,
        now: () => 0,
        cache: new BusTokenCache(),
        traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
      });
      const parents = m.calls.map(
        (call) => (call.init.headers as Record<string, string>).traceparent,
      );
      expect(parents).toHaveLength(2);
      for (const parent of parents) {
        expect(parent).toMatch(/^00-4bf92f3577b34da6a3ce929d0e0e4736-[0-9a-f]{16}-01$/);
      }
      // A fresh span per call, the same trace.
      expect(parents[0]).not.toBe(parents[1]);
      const lines = log.mock.calls.map((args) => String(args[0]));
      expect(lines).toContain(
        "admetos: POST /oauth2/token trace=4bf92f3577b34da6a3ce929d0e0e4736 -> 200",
      );
      expect(lines).toContain(
        "admetos: POST /v1/events trace=4bf92f3577b34da6a3ce929d0e0e4736 -> 200",
      );
    } finally {
      log.mockRestore();
    }
  });

  it("mints a trace id when the caller has none", async () => {
    const env = (await buildEnvelope(row(), ORG))!;
    const m = mockFetch(happy);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await publishToBus(env, CFG, { fetch: m.fetch, now: () => 0, cache: new BusTokenCache() });
    } finally {
      log.mockRestore();
    }
    const [a, b] = m.calls.map(
      (call) => (call.init.headers as Record<string, string>).traceparent.split("-")[1],
    );
    expect(a).toMatch(/^[0-9a-f]{32}$/);
    expect(b).toBe(a);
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
    // The delivery contract's reading (publishVerdict, ADR 0060): a conflict
    // or an early request is retried, a hop or cycle refusal and an
    // unlinked budget are final, and a refusal's reason never carries the body.
    expect((await run(bus(409))).kind).toBe("retry");
    expect((await run(bus(408))).kind).toBe("retry");
    expect((await run(bus(425))).kind).toBe("retry");
    expect((await run(bus(422))).kind).toBe("dropped");
    const budget = (url: string) =>
      url.endsWith("/oauth2/token") ? happy(url) : json(429, { error: "secret detail", code: "unlinked_budget" });
    expect(await run(budget)).toEqual({ kind: "dropped", reason: "bus HTTP 429 unlinked_budget", status: 429 });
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
      const spaceId = await ctx.db.insert("spaces", {
        name: "Work", parentType: "workspace", parentId: ws, position: 0, createdAt: 0,
      });
      const listId = await ctx.db.insert("lists", {
        name: "Scope", parentType: "space", parentId: spaceId, position: 0, createdAt: 0,
      });
      const statusId = await ctx.db.insert("listStatuses", {
        listId, name: "Open", category: "open", color: "#aaa", position: 0, createdAt: 0,
      });
      const taskId = await ctx.db.insert("tasks", {
        listId, statusId, title: "A task", assigneeClerkIds: [], createdByClerkId: "usr_owner001",
        position: 0, createdAt: 0,
      });
      await emitEvent(ctx, {
        scopeType: opts.personal ? "user" : "workspace",
        scopeId: opts.personal ? "usr_owner001" : ws,
        type: opts.type ?? "task.created",
        actor: { type: "user", id: "usr_owner001", name: "Owner" },
        entityType: "task",
        entityId: taskId,
        listId,
        entityTitle: "A task",
      });
      const fns = await ctx.db.system.query("_scheduled_functions").collect();
      return Promise.all(
        fns
          .filter((f) => f.name.startsWith("admetosBus"))
          .map(async (f) => {
            const { outboxId } = f.args[0] as { outboxId: Id<"admetosOutbox"> };
            return { args: f.args[0], row: await ctx.db.get(outboxId) };
          }),
      );
    });
  }

  it("schedules nothing while the bus is unconfigured", async () => {
    expect(await scheduled({ orgId: ORG })).toEqual([]);
  });

  it("schedules a publish for an org-mirrored workspace once configured", async () => {
    configure();
    const jobs = await scheduled({ orgId: ORG });
    expect(jobs).toHaveLength(1);
    // The row commits with the event, held by the first attempt (ADR 0060).
    expect(jobs[0]!.row).toMatchObject({
      orgId: ORG,
      type: "com.admetos.operate.task.created",
      status: "pending",
      attempts: 0,
      claimId: "first",
    });
  });

  it("skips workspaces with no org, personal scope and unmapped types", async () => {
    configure();
    expect(await scheduled({})).toEqual([]);
    expect(await scheduled({ orgId: ORG, personal: true })).toEqual([]);
    expect(await scheduled({ orgId: ORG, type: "task.updated" })).toEqual([]);
  });
});

describe("agents in the registry (Admetos ADR 0055)", () => {
  const AGENT = {
    status: "active" as const,
    stopped: false,
    lastSeenAt: Date.UTC(2026, 11, 7, 11),
    admetosAgentId: "agt_research01",
    recentRuns: ["succeeded", "failed", "succeeded"] as ("succeeded" | "failed")[],
    monthSpendMicros: 1_250_000,
    period: "2026-12",
  };
  const agentRow = (type: string) =>
    row({ type, entityId: "agent_1", entityTitle: "research-bot", listId: undefined, actorType: "user" });

  it("publishes a card with status, health, last activity and its own month's spend, the same agent as Govern's", async () => {
    const e = await buildEnvelope(agentRow("agent.connected"), ORG, { agent: AGENT });
    expectContract(e);
    expect(e?.type).toBe("com.admetos.operate.agent.updated");
    expect(e?.subject).toBe("urn:admetos:operate:agent:agent_1");
    expect(e?.data?.object).toEqual({
      is: "agent",
      title: "research-bot",
      status: "active",
      platform: "mcp",
      health: "degraded",
      lastActiveAt: "2026-12-07T11:00:00.000Z",
      spend: { period: "2026-12", micros: 1_250_000, currency: "USD" },
    });
    expect(e?.data?.links).toEqual([{ rel: "same_as", urn: "urn:admetos:govern:agent:agt_research01", is: "agent" }]);
  });

  it("a stopped agent reads paused; a removed one reads stopped, and an Operate-only agent links nothing", async () => {
    const stopped = await buildEnvelope(agentRow("agent.stopped"), ORG, { agent: { ...AGENT, stopped: true } });
    expect((stopped?.data?.object as { status: string }).status).toBe("paused");
    const removed = await buildEnvelope(agentRow("agent.removed"), ORG, {});
    expectContract(removed);
    expect(removed?.type).toBe("com.admetos.operate.agent.deleted");
    expect(removed?.data?.object).toEqual({ is: "agent", title: "research-bot", status: "stopped", platform: "mcp" });
    const local = await buildEnvelope(agentRow("agent.created"), ORG, { agent: { ...AGENT, admetosAgentId: undefined, monthSpendMicros: 0 } });
    expect(local?.type).toBe("com.admetos.operate.agent.created");
    expect(local?.data?.links ?? []).toEqual([]);
    expect((local?.data?.object as { spend?: unknown }).spend).toBeUndefined();
  });

  it("health is the runs' own record", () => {
    expect(agentHealth([])).toBe("unknown");
    expect(agentHealth(["running"])).toBe("unknown");
    expect(agentHealth(["succeeded", "succeeded"])).toBe("ok");
    expect(agentHealth(["failed", "abandoned", "failed", "succeeded"])).toBe("failing");
    expect(agentHealth(["succeeded", "succeeded", "succeeded", "succeeded", "failed", "failed"])).toBe("degraded");
    expect(agentHealth(["succeeded", "succeeded", "succeeded", "succeeded", "succeeded", "failed"])).toBe("ok");
  });
});
