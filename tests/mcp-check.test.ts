import { afterAll, describe, expect, it, vi } from "vitest";
import { convexTest } from "convex-test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import schema from "../convex/schema";
import { api } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { sha256Hex } from "../convex/_agentAuth";
import { ADMETOS_APP_AUDIENCE } from "../convex/_admetos";
import { anyApi } from "convex/server";
import { publicKeyFromSecret } from "../convex/buzz/_nostr";
import { RELAY_SEED_ENV } from "../convex/buzz/relay";
import manifest from "../public/.well-known/admetos-app.json";
import {
  checkMcpOAuth,
  formatMcpCheck,
  readToolsFromManifest,
  runMcpCheck,
  runMcpEvals,
  type McpCheckResult,
  type Tool,
} from "./support/mcp-check";

// /api/mcp under MCPJam (the Admetos repository's platform/docs/testing/mcp.md):
// the real route, every Next handler the OAuth flow touches, and the real
// Convex functions in convex-test. Only the edges are fake: Convex's network
// client is answered by this file's deployment, and the Admetos issuer is a
// local ES256 key. `npm run mcp:check` runs this file alone and prints every
// rule; `MCP_CHECK_UPDATE=1` rewrites the committed tool surfaces.

const state = vi.hoisted(() => ({
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  t: null as any,
}));

// Every Convex call the route, the token gate and the person tools make.
vi.mock("convex/browser", () => ({
  ConvexHttpClient: class {
    setAuth() {}
    query(ref: unknown, args: unknown) {
      return state.t.query(ref, args);
    }
    mutation(ref: unknown, args: unknown) {
      return state.t.mutation(ref, args);
    }
    action(ref: unknown, args: unknown) {
      return state.t.action(ref, args);
    }
  },
}));
// The OAuth endpoints resolve their client separately.
vi.mock("@/lib/oauth-server", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  oauthConvexClient: () => ({
    query: (ref: unknown, args: unknown) => state.t.query(ref, args),
    mutation: (ref: unknown, args: unknown) => state.t.mutation(ref, args),
  }),
}));

const ORIGIN = "https://www.operate.to";
const MCP = `${ORIGIN}/api/mcp`;
const ISSUER = "https://accounts.test";
const ORG = { id: "org_acme0001", slug: "acme", name: "Acme" };
const GLOBEX = { id: "org_globex01", slug: "globex", name: "Globex" };
const ALICE = { subject: "user_alice" };
const KEY = "cua_mcp_check_key_0001";

const saved = { ...process.env };
Object.assign(process.env, {
  NEXT_PUBLIC_CONVEX_URL: process.env.NEXT_PUBLIC_CONVEX_URL ?? "https://placeholder-000.convex.cloud",
  NEXT_PUBLIC_APP_URL: ORIGIN,
  ADMETOS_ISSUER: ISSUER,
  ADMETOS_AGENT_TOKEN_SECRET: "m".repeat(40),
  [RELAY_SEED_ENV]: "mcp-check-relay-seed-0123456789abcdef0123456789abcdef",
});
afterAll(() => {
  for (const k of ["NEXT_PUBLIC_APP_URL", "ADMETOS_ISSUER", "ADMETOS_AGENT_TOKEN_SECRET", RELAY_SEED_ENV]) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

const modules = import.meta.glob("../convex/**/*.*s");
const t = convexTest(schema, modules);
repairSearchIndexFake();
state.t = t;

/**
 * convex-test's search fake scans every row and splits the text field before
 * the equality filters can rule a row out; real Convex never indexes a row
 * without that field. Equality filters first: the same repair, and the same
 * reasoning, as tests/buzz-search.test.ts.
 */
function repairSearchIndexFake(): void {
  type Host = { syscall: (op: string, a: string) => string; asyncSyscall: unknown; jsSyscall: unknown };
  const holder = globalThis as unknown as { Convex?: Host };
  const base = holder.Convex;
  if (!base) return;
  const reorder = (jsonArgs: string) => {
    const parsed = JSON.parse(jsonArgs) as { query?: { source?: { type?: string; filters?: { type?: string }[] } } };
    const source = parsed.query?.source;
    if (source?.type !== "Search" || !Array.isArray(source.filters)) return jsonArgs;
    source.filters = [...source.filters.filter((f) => f.type !== "Search"), ...source.filters.filter((f) => f.type === "Search")];
    return JSON.stringify(parsed);
  };
  holder.Convex = {
    get syscall() {
      const inner = base.syscall;
      return (op: string, a: string) => inner(op, op === "1.0/queryStream" ? reorder(a) : a);
    },
    get asyncSyscall() {
      return base.asyncSyscall;
    },
    get jsSyscall() {
      return base.jsSyscall;
    },
  };
}

// Acme, mirrored from the Admetos org, owned by Alice, with one project's worth of work and an agent.
const seeded = await t.run(async (ctx) => {
  await ctx.db.insert("users", { clerkId: ALICE.subject, email: "alice@example.com", name: "Alice" });
  const workspaceId = await ctx.db.insert("workspaces", {
    name: ORG.name,
    slug: ORG.slug,
    ownerClerkId: ALICE.subject,
    createdAt: Date.now(),
    admetosOrgId: ORG.id,
  });
  await ctx.db.insert("memberships", { userClerkId: ALICE.subject, workspaceId, role: "owner", joinedAt: Date.now() });
  const agentId = await ctx.db.insert("agents", {
    name: "Checker",
    parentType: "workspace",
    parentId: workspaceId,
    createdByClerkId: ALICE.subject,
    createdAt: Date.now(),
    status: "active",
    role: "member",
    dailyActionLimit: 2000,
  });
  await ctx.db.insert("agentKeys", { agentId, keyHash: sha256Hex(KEY), keyPrefix: KEY.slice(0, 12), createdAt: Date.now() });
  // Chat signing keys, which the shell mints in the app (fixed, like every Chat test).
  for (const [principalType, principalId, secretKey] of [
    ["user", ALICE.subject, "01".repeat(32)],
    ["agent", agentId, "05".repeat(32)],
  ] as const) {
    await ctx.db.insert("buzzKeys", { principalType, principalId, pubkey: publicKeyFromSecret(secretKey), secretKey, createdAt: Date.now() });
  }
  return { workspaceId, agentId };
});
const alice = t.withIdentity(ALICE);
const spaceId = await alice.mutation(api.spaces.create, { name: "HQ", parentType: "workspace", parentId: seeded.workspaceId });
const listId = await alice.mutation(api.lists.create, { parentType: "space", parentId: spaceId, name: "Backlog" });
const taskId = await alice.mutation(api.tasks.create, { listId, title: "Ship it" });
const workspaceId: Id<"workspaces"> = seeded.workspaceId;

// The Admetos issuer: one local key, served the way the gate fetches it.
const keys = await generateKeyPair("ES256");
const jwks = { keys: [{ ...(await exportJWK(keys.publicKey)), kid: "k1", alg: "ES256", use: "sig" }] };
function issuer(url: URL): Response {
  if (url.pathname === "/.well-known/openid-configuration")
    return Response.json({ issuer: ISSUER, authorization_endpoint: `${ISSUER}/oauth2/authorize`, token_endpoint: `${ISSUER}/oauth2/token`, jwks_uri: `${ISSUER}/.well-known/jwks.json` });
  if (url.pathname === "/.well-known/jwks.json") return Response.json(jwks);
  return new Response("not found", { status: 404 });
}
let jti = 0;
function admetosToken(sub: string, org: typeof ORG, claims: Record<string, unknown>): Promise<string> {
  return new SignJWT({ org: { ...org, role: "member" }, client_id: "mcp-client", app: "operate", scope: "context:read context:write", jti: `jti_check_${++jti}`, ...claims })
    .setProtectedHeader({ alg: "ES256", kid: "k1", typ: "at+jwt" })
    .setIssuer(ISSUER)
    .setAudience(ADMETOS_APP_AUDIENCE)
    .setSubject(sub)
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(keys.privateKey);
}
const agentToken = (org: typeof ORG, scope = "context:read context:write") =>
  admetosToken("agent:agt_checker01", org, { org: { ...org, role: "agent" }, agent: { id: "agt_checker01", name: "checker" }, scope });
const personToken = (sub: string) => admetosToken(sub, ORG, {});

vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
  const url = new URL(String(input));
  if (url.origin === ISSUER) return issuer(url);
  throw new TypeError(`unexpected fetch ${url}`);
});

const mcpRoute = await import("../src/app/api/[transport]/route");
const prm = await import("../src/app/.well-known/oauth-protected-resource/route");
const asMetadata = await import("../src/app/.well-known/oauth-authorization-server/route");
const register = await import("../src/app/oauth/register/route");
const token = await import("../src/app/oauth/token/route");

type Handler = (req: Request) => Response | Promise<Response>;
type Handlers = Partial<Record<string, Handler>>;
/** The HTTP methods a route module exports, each called with the request alone. */
const handlers = (m: Record<string, unknown>): Handlers =>
  Object.fromEntries(["GET", "POST", "DELETE", "OPTIONS"].filter((k) => typeof m[k] === "function").map((k) => [k, m[k] as Handler]));
const routes: [RegExp, Handlers][] = [
  [/^\/api\/mcp$/, handlers(mcpRoute)],
  [/^(\/api\/mcp)?\/\.well-known\/oauth-protected-resource(\/.*)?$/, handlers(prm)],
  [/^(\/api\/mcp)?\/\.well-known\/oauth-authorization-server(\/.*)?$/, handlers(asMetadata)],
  [/^\/oauth\/register$/, handlers(register)],
  [/^\/oauth\/token$/, handlers(token)],
];

// Alice on the consent page, choosing the Checker agent: what oauth-authorize.tsx does when she clicks Allow.
const consented: string[] = [];
async function consent(url: URL): Promise<Response> {
  const q = url.searchParams;
  const redirectUri = q.get("redirect_uri") ?? "";
  const code = `code_${crypto.randomUUID()}`;
  await alice.mutation(api.oauth.approveAuthorization, {
    clientId: q.get("client_id") ?? "",
    redirectUri,
    scope: q.get("scope") ?? "",
    resource: q.get("resource") ?? "",
    codeChallenge: q.get("code_challenge") ?? "",
    codeChallengeMethod: q.get("code_challenge_method") ?? "",
    code,
    agentId: seeded.agentId,
  });
  const target = new URL(redirectUri);
  target.searchParams.set("code", code);
  if (q.get("state")) target.searchParams.set("state", q.get("state")!);
  target.searchParams.set("iss", ORIGIN);
  consented.push(target.toString());
  return new Response(null, { status: 302, headers: { location: target.toString() } });
}

const operate = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const req = new Request(input, init);
  const url = new URL(req.url);
  if (url.origin !== ORIGIN) throw new TypeError(`no route to ${req.url}`);
  if (url.pathname === "/oauth/authorize" && req.method === "GET") return consent(url);
  const route = routes.find(([path]) => path.test(url.pathname))?.[1];
  const handler = route?.[req.method];
  return handler ? handler(req) : new Response("not found", { status: route ? 405 : 404 });
}) as typeof fetch;

async function rpc(bearer: string, method: string, params: unknown): Promise<{ result?: { content?: { type: string; text?: string }[]; structuredContent?: unknown; isError?: boolean }; error?: unknown }> {
  const res = await operate(MCP, {
    method: "POST",
    headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const text = await res.text();
  return JSON.parse(text.split("\n").find((l) => l.startsWith("data:"))?.slice(5) ?? text);
}

async function toolsList(bearer: string): Promise<Tool[]> {
  return ((await rpc(bearer, "tools/list", {})).result as unknown as { tools: Tool[] }).tools;
}

/** A write through the MCP, the way an agent makes the records the reads then find. */
async function make(name: string, args: Record<string, unknown>, bearer = KEY): Promise<Record<string, unknown>> {
  const { result, error } = await rpc(bearer, "tools/call", { name, arguments: args });
  if (error || !result || result.isError) throw new Error(`${name}: ${JSON.stringify(error ?? result)}`);
  const out = (result.structuredContent ?? JSON.parse(result.content?.find((c) => c.type === "text")?.text ?? "{}")) as Record<string, unknown>;
  // A tool that returns a bare id or list is wrapped as { result }.
  const inner = Object.keys(out).length === 1 && "result" in out ? out.result : out;
  return (typeof inner === "string" ? { id: inner } : inner) as Record<string, unknown>;
}
const id = (r: Record<string, unknown>, ...keys: string[]) => {
  for (const k of keys) if (typeof r[k] === "string") return r[k] as string;
  throw new Error(`no ${keys.join("/")} in ${JSON.stringify(r)}`);
};

const project = await make("create_project", { name: "Launch", spaceId });
const projectId = id(project, "projectId", "id", "_id");
const sprint = await make("create_sprint", { name: "Sprint 1", startDate: "2026-12-07", endDate: "2026-12-21" });
const doc = await make("create_doc", { title: "Notes", text: "Ship it." });
const page = await make("write_page", { title: "Runbook", markdown: "# Runbook" });
const channel = await make("create_channel", { name: "launch" });
await make("claim_task", { taskId });
const run = await make("start_run", { title: "Check", taskId });
const packet = await make("create_context_packet", { listId, title: "Brief", content: "What we know." });
await make("add_comment", { parentType: "task", parentId: taskId, body: "Looks right." });
await make("ask_question", { projectId, body: "Which region?" });
const plan = await make("create_execution_plan", {
  idempotencyKey: "mcp-check-plan",
  spaceId,
  name: "Launch plan",
  objective: "Ship the launch.",
  sourceContext: "Build it, then check it.",
  successCriteria: ["It ships."],
  phases: [{ ref: "build", name: "Build" }],
  projects: [{ ref: "app", name: "App", phaseRef: "build", tasks: [{ ref: "build", title: "Build it" }] }],
});
const planId = id(plan, "planId");
// A process in the list, and one run of it.
const processId = id(
  await make("create_process", { listId, name: "Month-end close", steps: [{ title: "Reconcile" }, { title: "Close the books" }] }),
  "id",
);
const instanceId = id(await make("start_process", { processId }), "id");
// The first value of a key anywhere in an answer: a catalog template's slug, a posted message's id.
const first = (r: unknown, key: string) => new RegExp(`"${key}":"([^"]+)"`).exec(JSON.stringify(r))?.[1];
const templateSlug = first(await make("list_templates", {}), "slug");
// A Chat room Alice opens, which the agent joins and posts in.
const room = (await alice.mutation(anyApi.buzz.channels.create, { scopeType: "workspace", scopeId: seeded.workspaceId, name: "general", visibility: "open" })) as { channelId: string };
await make("chat_join_channel", { channelId: room.channelId });
const posted = await make("chat_post_message", { channelId: room.channelId, body: "Shipping today." });
const chatRootId = first(posted, "id") ?? first(posted, "eventId");

// A read tool's required arguments, by name, from what was made above.
const ARGUMENT: Record<string, unknown> = {
  taskId,
  listId,
  spaceId,
  workspaceId,
  projectId,
  sprintId: id(sprint, "sprintId", "id", "_id"),
  docId: id(doc, "docId", "id", "_id"),
  pageId: id(page, "pageId", "id", "_id"),
  channelId: id(channel, "channelId", "id", "_id"),
  runId: id(run, "runId", "id", "_id"),
  packetId: id(packet, "packetId", "id", "_id"),
  planId,
  processId,
  instanceId,
  parentType: "task",
  parentId: taskId,
  slug: "collaboration-protocol",
  credits: 100,
  query: "ship",
  q: "ship",
  text: "ship",
};
function fixturesFor(tools: Tool[], reads: Set<string>, own: Record<string, Record<string, unknown>> = {}) {
  const out: Record<string, Record<string, unknown>> = {};
  for (const tool of tools) {
    if (!reads.has(tool.name)) continue;
    const required = tool.inputSchema?.required ?? [];
    if (own[tool.name]) out[tool.name] = own[tool.name];
    else if (required.length && required.every((r) => r in ARGUMENT)) out[tool.name] = Object.fromEntries(required.map((r) => [r, ARGUMENT[r]]));
  }
  return out;
}

const reads = new Set(readToolsFromManifest(manifest));
const operateFixtures = (tools: Tool[]) =>
  fixturesFor(tools, reads, {
    ...(templateSlug ? { get_template: { slug: templateSlug } } : {}),
    chat_read_channel: { channelId: room.channelId },
    chat_read_thread: { channelId: room.channelId, rootId: chatRootId },
  });
const BILLING_OFF = { buy_credits: "billing is off until a payment facilitator is configured (X402_FACILITATOR_URL)" };

/** The route on a loopback port, for the stdio proxy, which only speaks to a URL. */
async function listen(): Promise<{ url: string; close: () => Promise<void> }> {
  const http = await import("node:http");
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers.set(k, v);
    const answer = await operate(`${ORIGIN}${req.url}`, { method: req.method, headers, body: chunks.length ? Buffer.concat(chunks) : undefined });
    res.writeHead(answer.status, Object.fromEntries(answer.headers));
    res.end(Buffer.from(await answer.arrayBuffer()));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as { port: number };
  return { url: `http://127.0.0.1:${port}/api/mcp`, close: () => new Promise((done) => server.close(() => done())) };
}
const snapshot = (name: string) => new URL(`./mcp-surface/${name}.json`, import.meta.url).pathname;

describe("/api/mcp under MCPJam", () => {
  it("carries the original run identity through a retry on the MCP route",async()=>{
    const key="cua_mcp_attempt_check";
    const agentId=await t.run(async ctx=>{
      const agentId=await ctx.db.insert("agents",{
        name:"Review worker",parentType:"workspace",parentId:seeded.workspaceId,
        status:"active",capabilities:["review"],createdByClerkId:ALICE.subject,createdAt:Date.now()
      });
      await ctx.db.insert("agentKeys",{agentId,keyHash:sha256Hex(key),keyPrefix:key.slice(0,12),createdAt:Date.now()});
      return agentId;
    });
    const plan=await t.mutation(api.agentApi.createExecutionPlan,{
      apiKey:KEY,idempotencyKey:"retry-proof",spaceId,name:"Delivery",objective:"Complete a review",
      sourceContext:"Review the work",successCriteria:["Checked"],phases:[{ref:"work",name:"Work"}],
      projects:[{ref:"app",name:"App",phaseRef:"work",tasks:[{ref:"check",title:"Review",assigneeIds:[agentId],requiredCapabilities:["review"]}]}],
    });
    const taskId=plan.tasks[0].taskId;
    await alice.mutation(api.executionPlans.review,{planId:plan.planId,decision:"approved",note:"Accepted the review plan and task scope."});
    await t.mutation(api.agentApi.dispatchExecutionWave,{apiKey:KEY,planId:plan.planId,idempotencyKey:"start-review"});
    const task=await t.query(api.agentApi.getTask,{apiKey:key,taskId});
    await t.mutation(api.agentApi.acknowledgeTaskContext,{apiKey:key,taskId,packets:task.contextPackets.map(p=>({packetId:p.packetId,version:p.version}))});
    const start=async()=>{
      await make("claim_task",{taskId},key);
      return id(await make("start_run",{taskId,title:"Review"},key),"runId","id");
    };
    const previous=await start();
    await make("finish_run",{runId:previous,status:"failed",error:"interrupted"},key);
    const current=await start();
    await make("finish_run",{runId:current,status:"succeeded",summary:"Reviewed"},key);
    await expect(make("complete_task",{taskId},key)).rejects.toThrow(/run/i);
    await expect(make("complete_task",{taskId,runId:previous},key)).rejects.toThrow(/run/i);
    expect(await make("complete_task",{taskId,runId:current},key)).toMatchObject({applied:true});
  });

  it("preserves inbox arrays and resumes a paged read through the actual MCP route", async () => {
    const key = "cua_mcp_inbox_check";
    const ids = await t.run(async (ctx) => {
      const agentId = await ctx.db.insert("agents", {
        name: "Inbox reader",
        parentType: "workspace",
        parentId: seeded.workspaceId,
        createdByClerkId: ALICE.subject,
        status: "active",
        createdAt: Date.now(),
      });
      await ctx.db.insert("agentKeys", {
        agentId,
        keyHash: sha256Hex(key),
        keyPrefix: key.slice(0, 12),
        createdAt: Date.now(),
      });
      const ids = [];
      for (let i = 0; i < 51; i++) {
        ids.push(
          await ctx.db.insert("agentPingDeliveries", {
            agentId,
            workspaceId: seeded.workspaceId,
            type: "task.ready",
            payload: { i },
            status: "poll_required",
            attempts: 0,
            createdAt: 1,
          }),
        );
      }
      return ids;
    });
    const list = (args: Record<string, unknown>) =>
      make("list_wake_inbox", args, key);
    const legacy = await list({});
    expect(Array.isArray(legacy)).toBe(true);
    expect(legacy).toHaveLength(50);
    expect(legacy[0]).toMatchObject({ deliveryId: ids[50] });
    const first = await list({ pageSize: 1 });
    expect(first.deliveries).toMatchObject([{ deliveryId: ids[0] }]);
    expect(first.nextCursor).toEqual(expect.any(String));
    const ack = () => make("acknowledge_wake", { deliveryId: ids[0] }, key);
    expect((await ack()).firstAcknowledgment).toBe(true);
    expect((await ack()).firstAcknowledgment).toBe(false);
    const last = await list({ cursor: first.nextCursor });
    expect(last.deliveries).toHaveLength(50);
    expect(last.deliveries).toMatchObject(
      ids.slice(1).map((deliveryId) => ({ deliveryId })),
    );
    expect(last.nextCursor).toBeNull();
    await expect(list({ pageSize: 51 })).rejects.toThrow(/pageSize/i);
    await expect(list({ cursor: "broken" })).rejects.toThrow(/cursor/i);
  });

  it("passes the MCP check with an Operate key", { timeout: 300_000 }, async () => {
    const tools = await toolsList(KEY);
    const report = await runMcpCheck({
      name: "operate",
      target: { url: MCP, fetch: operate, token: KEY },
      readTools: (tool) => reads.has(tool.name),
      fixtures: operateFixtures(tools),
      snapshot: { path: snapshot("operate") },
      toolErrorsExpected: BILLING_OFF,
      auth: { forbidden: { token: await agentToken(GLOBEX), why: "an Admetos agent token for an org no workspace mirrors" } },
      timeoutMs: 60_000,
    });
    expect(report.failures, formatMcpCheck(report)).toEqual([]);
  });

  it("serves the same surface through the stdio proxy (mcp/)", { timeout: 300_000 }, async () => {
    const upstream = await listen();
    try {
      const report = await runMcpCheck({
        name: "operate",
        target: { command: process.execPath, args: ["mcp/index.mjs", "--url", upstream.url, "--key", KEY], cwd: new URL("..", import.meta.url).pathname },
        readTools: (tool) => reads.has(tool.name),
        fixtures: operateFixtures(await toolsList(KEY)),
        toolErrorsExpected: BILLING_OFF,
        // The proxy forwards the hosted tools as they are, so it is held to the hosted snapshot.
        snapshot: { path: snapshot("operate") },
        auth: { notApplicable: "stdio: the proxy holds the key, and the hosted check covers 401 and 403" },
        protocol: false,
        timeoutMs: 60_000,
      });
      expect(report.failures, formatMcpCheck(report)).toEqual([]);
    } finally {
      await upstream.close();
    }
  });

  it("passes it with an Admetos person token: the person tools", { timeout: 120_000 }, async () => {
    const bearer = await personToken(ALICE.subject);
    const tools = await toolsList(bearer);
    const report = await runMcpCheck({
      name: "operate-person",
      target: { url: MCP, fetch: operate, token: bearer },
      readTools: (tool) => reads.has(tool.name),
      fixtures: fixturesFor(tools, reads),
      snapshot: { path: snapshot("operate-person") },
      auth: { forbidden: { token: await personToken("user_stranger"), why: "a person who is not a member of the org's workspace" } },
      protocol: false,
    });
    expect(report.failures, formatMcpCheck(report)).toEqual([]);
  });

  it("refuses a write a token's scope does not allow, as a tool error", async () => {
    // Operate's HTTP line is the token itself (401) and the org (403); scope is per tool, so a
    // read-only token is let in and its write is refused by the tool.
    const { result } = await rpc(await agentToken(ORG, "context:read"), "tools/call", { name: "create_task", arguments: { listId, title: "x" } });
    expect(result?.isError).toBe(true);
    expect(result?.content?.[0]?.text).toMatch(/context:write/);
  });

  it("passes MCPJam's OAuth flow, from the 401 to a call with the token", { timeout: 120_000 }, async () => {
    const results: McpCheckResult[] = await checkMcpOAuth(
      { url: MCP, fetch: operate },
      {
        config: {
          protocolVersion: "2025-11-25",
          registrationStrategy: "dcr",
          auth: { mode: "headless" },
          redirectUrl: "http://127.0.0.1:6274/oauth/callback",
          stepTimeout: 15_000,
        },
        mustPass: [
          "received_401_unauthorized",
          "received_resource_metadata",
          "received_authorization_server_metadata",
          "received_client_credentials",
          "received_authorization_code",
          "received_access_token",
          "authenticated_mcp_request",
          "complete",
        ],
      },
    );
    const failures = results.filter((r) => !r.ok).map((r) => `${r.id}: ${r.detail ?? "failed"}`);
    const text = formatMcpCheck({ ok: !failures.length, results, tools: [], failures });
    if (process.env.MCP_CHECK_VERBOSE === "1") console.log(text);
    expect(failures, text).toEqual([]);
    expect(consented).toHaveLength(1);
  });

  // Off unless MCP_EVALS=1 with MCP_EVAL_MODEL and MCP_EVAL_API_KEY: a model, not this file, decides these.
  it("leads a model to the right tool (MCP_EVALS=1)", { timeout: 600_000 }, async () => {
    const results = await runMcpEvals({
      target: { url: MCP, fetch: operate, token: KEY },
      cases: [
        { id: "op_start", prompt: "You just connected to Operate. What do you call first?", expectTool: "brief" },
        { id: "op_next", prompt: "Find me the next task I should work on.", expectTool: "next_task" },
      ],
    });
    for (const r of results ?? []) expect(r.accuracy, r.id).toBeGreaterThanOrEqual(0.66);
  });
});
