import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { convexTest } from "convex-test";
import {
  SignJWT,
  createLocalJWKSet,
  exportJWK,
  generateKeyPair,
  jwtVerify,
  type CryptoKey,
  type JWTVerifyGetKey,
} from "jose";
import schema from "../convex/schema";
import { api, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { sha256Hex } from "../convex/_agentAuth";
import { AGENT_TOKEN_HEADER } from "../convex/_admetosBus";

// Admetos ADR 0019: an event caused by an agent that called Operate with its
// Admetos agent token goes on the bus as that agent, with the token attached
// in the `admetos-agent-token` header. Everything else stays `system`.
//
// The fixtures follow @admetos/conformance: an ES256 issuer, an agent token
// for `urn:admetos:app:operate`, and a mock bus that applies the bus's own
// rule (specs/events.md "Actor") offline: verify the attached token against
// the issuer's keys, audience = the publishing app, org = the machine
// token's, actorid = the token's agent; refuse an agent actor without it.

const modules = import.meta.glob("../convex/**/*.*s");

const ISSUER = "https://accounts.test";
const EVENTS = "https://events.test";
const APP = "operate";
const ORG = "org_acme0001";
const AGENT = { id: "agt_scout0001", name: "Scout" };

let signingKey: CryptoKey;
let keys: JWTVerifyGetKey;

beforeAll(async () => {
  const pair = await generateKeyPair("ES256");
  signingKey = pair.privateKey;
  const jwk = await exportJWK(pair.publicKey);
  keys = createLocalJWKSet({ keys: [{ ...jwk, kid: "k1", alg: "ES256", use: "sig" }] });
});

async function agentToken(opts: { exp?: number; aud?: string } = {}): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return await new SignJWT({
    org: { id: ORG, slug: "acme", name: "Acme", role: "agent" },
    agent: AGENT,
    client_id: "govern-web",
    app: "govern",
    scope: "context:read context:write",
    jti: `jti_${Math.random().toString(36).slice(2)}`,
  })
    .setProtectedHeader({ alg: "ES256", kid: "k1", typ: "at+jwt" })
    .setIssuer(ISSUER)
    .setAudience(opts.aud ?? `urn:admetos:app:${APP}`)
    .setSubject(`agent:${AGENT.id}`)
    .setIssuedAt(now)
    .setExpirationTime(opts.exp ?? now + 300)
    .sign(signingKey);
}

type Published = {
  envelope: Record<string, unknown>;
  agentToken: string | undefined;
};

/** The bus's actor rule for a machine token, offline. */
async function busAnswer(req: Request, published: Published[]): Promise<Response> {
  const body = (await req.json()) as { events: Record<string, unknown>[] };
  const attached = req.headers.get(AGENT_TOKEN_HEADER) ?? undefined;
  let agentId: string | undefined;
  if (attached !== undefined) {
    try {
      const { payload } = await jwtVerify(attached, keys, {
        issuer: ISSUER,
        audience: `urn:admetos:app:${APP}`,
        typ: "at+jwt",
        clockTolerance: 30,
      });
      const org = payload.org as { id?: string; role?: string } | undefined;
      if (!payload.sub?.startsWith("agent:") || org?.role !== "agent") throw new Error("not an agent token");
      if ((payload.exp ?? 0) - (payload.iat ?? 0) > 300) throw new Error("too long-lived");
      if (org.id !== ORG) return new Response("another workspace", { status: 403 });
      agentId = payload.sub.slice("agent:".length);
    } catch (err) {
      return new Response(`invalid agent token: ${String(err)}`, { status: 401 });
    }
    if (!body.events.some((e) => e.actortype === "agent")) {
      return new Response("agent token with no agent event", { status: 400 });
    }
  }
  for (const e of body.events) {
    if (e.actortype === "agent" && (agentId === undefined || e.actorid !== agentId || e.orgid !== ORG)) {
      return new Response(`event ${String(e.id)}: agent actor not proven`, { status: 403 });
    }
    if (e.actortype === "system" && e.actorid !== APP) {
      return new Response("system actor must be the app", { status: 403 });
    }
  }
  for (const e of body.events) published.push({ envelope: e, agentToken: attached });
  return Response.json({ accepted: body.events.length }, { status: 202 });
}

const envKeys = [
  "ADMETOS_EVENTS_URL",
  "ADMETOS_ISSUER",
  "ADMETOS_CLIENT_ID",
  "ADMETOS_CLIENT_SECRET",
] as const;
const saved = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));

let published: Published[];
let busRequests: number;

beforeEach(() => {
  // Scheduled functions run only when a test runs them (Date stays real, so
  // token lifetimes mean what they say).
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  process.env.ADMETOS_EVENTS_URL = EVENTS;
  process.env.ADMETOS_ISSUER = ISSUER;
  process.env.ADMETOS_CLIENT_ID = "operate-web";
  process.env.ADMETOS_CLIENT_SECRET = "test-secret";
  published = [];
  busRequests = 0;
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === `${ISSUER}/oauth2/token`) {
        return Response.json({ access_token: "machine-token", expires_in: 300 });
      }
      if (url === `${EVENTS}/v1/events`) {
        busRequests++;
        return busAnswer(new Request(url, init), published);
      }
      throw new Error(`unexpected fetch ${url}`);
    }),
  );
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  for (const k of envKeys) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

/** A workspace mirroring ORG, a list in it, and the Admetos agent, promoted. */
async function setup() {
  const t = convexTest(schema, modules);
  const ids = await t.run(async (ctx) => {
    const workspaceId = await ctx.db.insert("workspaces", {
      name: "Acme",
      slug: "acme",
      ownerClerkId: "usr_owner001",
      createdAt: Date.now(),
      admetosOrgId: ORG,
    });
    const spaceId = await ctx.db.insert("spaces", {
      name: "HQ",
      parentType: "workspace",
      parentId: workspaceId,
      position: 0,
      createdAt: Date.now(),
    });
    const listId = await ctx.db.insert("lists", {
      name: "Inbox",
      parentType: "space",
      parentId: spaceId,
      position: 0,
      createdAt: Date.now(),
    });
    await ctx.db.insert("listStatuses", {
      listId,
      name: "To Do",
      color: "#aaa",
      category: "open",
      position: 0,
      createdAt: Date.now(),
    });
    const agentId = await ctx.db.insert("agents", {
      name: AGENT.name,
      parentType: "workspace",
      parentId: workspaceId,
      status: "active",
      role: "member",
      admetosAgentId: AGENT.id,
      createdByClerkId: `admetos-agent:${AGENT.id}`,
      createdAt: Date.now(),
    });
    return { workspaceId, listId, agentId };
  });
  return { t, ...ids };
}

/** What the MCP route's registration leaves behind: the hash, never the token. */
async function register(
  t: ReturnType<typeof convexTest>,
  agentId: Id<"agents">,
  token: string,
  expiresAt: number,
) {
  await t.run((ctx) =>
    ctx.db.insert("admetosAgentTokens", {
      tokenHash: sha256Hex(token),
      agentId,
      scopes: ["context:read", "context:write"],
      expiresAt,
      createdAt: Date.now(),
    }),
  );
}

type PublishArgs = {
  outboxId: Id<"admetosOutbox">;
  agent?: { id: string; token: string; expiresAt: number };
};

async function scheduledPublishes(t: ReturnType<typeof convexTest>): Promise<PublishArgs[]> {
  return t.run(async (ctx) => {
    const fns = await ctx.db.system.query("_scheduled_functions").collect();
    return fns
      .filter((f) => f.name.startsWith("admetosBus") && f.state.kind === "pending")
      .map((f) => f.args[0] as PublishArgs);
  });
}

describe("agent actors on the bus", () => {
  it("publishes an Admetos agent's task as the agent, with its token attached", async () => {
    const { t, listId, agentId } = await setup();
    const token = await agentToken();
    await register(t, agentId, token, Date.now() + 300_000);

    await t.mutation(api.agentApi.createTask, { apiKey: token, listId, title: "Ship it" });

    const jobs = await scheduledPublishes(t);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.agent).toEqual({ id: AGENT.id, token, expiresAt: expect.any(Number) });

    await t.action(internal.admetosBus.publish, jobs[0]!);
    expect(published).toHaveLength(1);
    expect(published[0]!.agentToken).toBe(token);
    expect(published[0]!.envelope).toMatchObject({
      type: "com.admetos.operate.task.created",
      actortype: "agent",
      actorid: AGENT.id,
      orgid: ORG,
      // Consumers that read the Operate actor keep it.
      data: expect.objectContaining({ actor: { type: "agent", id: agentId } }),
    });
    // The token is a header, never part of the envelope.
    expect(JSON.stringify(published[0]!.envelope)).not.toContain(token);
  });

  it("keeps the system actor for an agent on an Operate key", async () => {
    const { t, listId, agentId } = await setup();
    const apiKey = "cua_test_key_scout";
    await t.run((ctx) =>
      ctx.db.insert("agentKeys", {
        agentId,
        keyHash: sha256Hex(apiKey),
        keyPrefix: apiKey.slice(0, 12),
        createdAt: Date.now(),
      }),
    );

    await t.mutation(api.agentApi.createTask, { apiKey, listId, title: "Ship it" });
    const jobs = await scheduledPublishes(t);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.agent).toBeUndefined();

    await t.action(internal.admetosBus.publish, jobs[0]!);
    expect(published[0]!.agentToken).toBeUndefined();
    expect(published[0]!.envelope).toMatchObject({
      actortype: "system",
      actorid: APP,
      data: expect.objectContaining({ actor: { type: "agent", id: agentId } }),
    });
  });

  it("does not hand a token with under a minute left to the publish", async () => {
    const { t, listId, agentId } = await setup();
    const token = await agentToken({ exp: Math.floor(Date.now() / 1000) + 45 });
    await register(t, agentId, token, Date.now() + 45_000);

    await t.mutation(api.agentApi.createTask, { apiKey: token, listId, title: "Late" });
    const jobs = await scheduledPublishes(t);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.agent).toBeUndefined();
  });

  it("publishes as system when the token expires before the publish runs", async () => {
    const { t, listId, agentId } = await setup();
    const token = await agentToken();
    await register(t, agentId, token, Date.now() + 300_000);
    await t.mutation(api.agentApi.createTask, { apiKey: token, listId, title: "Slow" });
    const [job] = await scheduledPublishes(t);

    // The publish ran late: the token it carried is about to lapse.
    await t.action(internal.admetosBus.publish, {
      ...job!,
      agent: { ...job!.agent!, expiresAt: Date.now() + 5_000 },
    });
    expect(published).toHaveLength(1);
    expect(published[0]!.agentToken).toBeUndefined();
    expect(published[0]!.envelope).toMatchObject({ actortype: "system", actorid: APP });
  });

  it("falls back to system, without the token, when the bus refuses the proof", async () => {
    const { t, listId, agentId } = await setup();
    // Minted for another app: the bus cannot accept it as Operate's proof.
    const token = await agentToken({ aud: "urn:admetos:app:pipes" });
    await register(t, agentId, token, Date.now() + 300_000);
    await t.mutation(api.agentApi.createTask, { apiKey: token, listId, title: "Refused" });
    const [job] = await scheduledPublishes(t);

    await t.action(internal.admetosBus.publish, job!);
    // The refused proof, then at once the same event as `system`, in the
    // same attempt, without the token.
    expect(busRequests).toBe(2);
    expect(published).toHaveLength(1);
    expect(published[0]!.agentToken).toBeUndefined();
    expect(published[0]!.envelope).toMatchObject({ actortype: "system", actorid: APP });
    const row = await t.run((ctx) => ctx.db.get(job!.outboxId));
    expect(row).toMatchObject({ status: "sent", attempts: 1 });
    // The token was never written down.
    expect(JSON.stringify(row)).not.toContain(token);
  });

  it("never names a person's event as the agent", async () => {
    const { t, listId, agentId } = await setup();
    const token = await agentToken();
    await register(t, agentId, token, Date.now() + 300_000);
    // A person's write in its own mutation: no agent authenticated there.
    await t.run(async (ctx) => {
      const { emitEvent } = await import("../convex/events");
      const workspace = await ctx.db.query("workspaces").first();
      const statusId = (await ctx.db.query("listStatuses").first())!._id;
      const taskId = await ctx.db.insert("tasks", {
        listId, statusId, title: "A task", assigneeClerkIds: [], createdByClerkId: "usr_owner001",
        position: 0, createdAt: 0,
      });
      await emitEvent(ctx, {
        scopeType: "workspace",
        scopeId: workspace!._id,
        type: "task.created",
        actor: { type: "user", id: "usr_owner001", name: "Owner" },
        entityType: "task",
        entityId: taskId,
        entityTitle: "Theirs",
        listId,
      });
    });
    const jobs = await scheduledPublishes(t);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.agent).toBeUndefined();
  });
});
