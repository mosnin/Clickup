import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import manifest from "../public/.well-known/admetos-app.json";
import {
  ADMETOS_SCOPES_META,
  TARGET_KINDS,
  admetosScopesFor,
  isIrreversible,
  targetArguments,
  toolDeclaration,
} from "../src/lib/admetos/tool-policy";
import { DEPRECATED_TOOL_ALIASES } from "../src/lib/mcp-tool-aliases";
import * as kit from "./support/admetos-conformance/index.js";
import {
  formatResults,
  runConformance,
} from "./support/admetos-conformance/index.js";

// The manifest's mcp.tools against the tools /api/mcp really serves. Under
// ADR 0025 and 0026 the gateway trusts only the manifest and treats a tool it
// does not name as destructive and irreversible, so an undeclared tool sends
// every call through approval. The catalogs here come from tools/list on the
// real route, never from a list retyped in this file.

// Which principal the route sees, by bearer, without minting tokens: the gate
// has its own tests (admetos-agent-tokens, admetos-person-tokens).
vi.mock("@/lib/admetos/agent-token", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  admetosTokenGate: async (req: Request) => {
    const bearer = req.headers.get("authorization") ?? "";
    if (bearer === "Bearer admetos-agent") return { kind: "agent" };
    if (bearer === "Bearer admetos-person") return { kind: "person" };
    return { kind: "operate" };
  },
}));
// The handlers' auth step asks Convex who the bearer is; any answer will do.
// Every mutation's arguments are kept, so a test can see what a tool handed
// Convex after the route's boundary rewrites.
const mutations: unknown[] = [];
vi.mock("convex/browser", () => ({
  ConvexHttpClient: class {
    async query() {
      return { userId: "usr_test" };
    }
    async mutation(_fn: unknown, args: unknown) {
      mutations.push(args);
      return { agentId: "agent_test" };
    }
  },
}));
process.env.NEXT_PUBLIC_CONVEX_URL ??= "https://placeholder-000.convex.cloud";

const route = await import("../src/app/api/[transport]/route");
const protectedResource = await import("../src/app/.well-known/oauth-protected-resource/route");
const authorizationServer = await import("../src/app/.well-known/oauth-authorization-server/route");
const openidConfiguration = await import("../src/app/.well-known/openid-configuration/route");

/**
 * Operate's own MCP endpoint, as a person's AI client reaches it at
 * operate.to/api/mcp: the route, its protected resource metadata and the
 * authorization server's discovery, in process. The bearer it hands a client
 * is an Operate key; the gate above treats it as one.
 */
const mcpEndpoint: kit.McpEndpoint = {
  url: "https://www.operate.to/api/mcp",
  authorizationServer: true,
  async fetch(req) {
    const path = new URL(req.url).pathname;
    if (path === "/api/mcp") {
      return req.method === "OPTIONS" ? route.OPTIONS(req) : route.POST(req);
    }
    if (path.startsWith("/.well-known/oauth-protected-resource")) {
      return req.method === "OPTIONS" ? protectedResource.OPTIONS(req) : protectedResource.GET(req);
    }
    if (path.startsWith("/.well-known/oauth-authorization-server")) return authorizationServer.GET(req);
    if (path.startsWith("/.well-known/openid-configuration")) return openidConfiguration.GET(req);
    return new Response(null, { status: 404 });
  },
  async token(profile) {
    return profile.pastedHeader === "authorization" ? "Bearer cua_test" : "cua_test";
  },
};

type ListedTool = {
  name: string;
  inputSchema?: unknown;
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    openWorldHint?: boolean;
  };
  _meta?: Record<string, unknown>;
};

async function toolsList(bearer: string): Promise<ListedTool[]> {
  const res = await route.POST(
    new Request("https://operate.to/api/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${bearer}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    }),
  );
  expect(res.status).toBe(200);
  const text = await res.text();
  const data = text
    .split("\n")
    .find((line) => line.startsWith("data:"))
    ?.slice(5);
  const body = JSON.parse(data ?? text) as {
    result: { tools: ListedTool[]; nextCursor?: string };
  };
  // One page: a cursor would mean this test saw only part of the catalog.
  expect(body.result.nextCursor).toBeUndefined();
  return body.result.tools;
}

const operateCatalog = await toolsList("cua_test");
const agentCatalog = await toolsList("admetos-agent");
const personCatalog = await toolsList("admetos-person");
const declared = manifest.mcp.tools.map((d) => d.name);
const names = (tools: ListedTool[]) => tools.map((t) => t.name).sort();

describe("the manifest declares every MCP tool", () => {
  it("names each tool an Admetos principal can call, and nothing else", () => {
    const served = new Set([...names(agentCatalog), ...names(personCatalog)]);
    // A renamed tool is still callable under its old name (the route
    // rewrites the call), so the gateway sees that name and must find it.
    const callable = new Set([...served, ...Object.keys(DEPRECATED_TOOL_ALIASES)]);
    expect([...declared].sort()).toEqual([...callable].sort());
    expect(new Set(declared).size).toBe(declared.length);
  });

  it("declares each deprecated alias exactly as the tool it calls", () => {
    const served = new Set(names(agentCatalog));
    const aliases = Object.entries(DEPRECATED_TOOL_ALIASES);
    expect(aliases.length).toBeGreaterThan(0);
    for (const [alias, target] of aliases) {
      expect([alias, served.has(alias), served.has(target)]).toEqual([
        alias,
        false,
        true,
      ]);
      const { name: _a, ...aliasPolicy } = toolDeclaration(alias);
      const { name: _t, ...targetPolicy } = toolDeclaration(target);
      expect([alias, aliasPolicy]).toEqual([alias, targetPolicy]);
    }
  });

  it("serves an Admetos agent the same tools as an Operate key", () => {
    expect(names(agentCatalog)).toEqual(names(operateCatalog));
    expect(agentCatalog.length).toBeGreaterThan(150);
  });

  it("agrees with Operate's own read and open-world classification", () => {
    for (const tool of [...operateCatalog, ...personCatalog]) {
      const { effect } = toolDeclaration(tool.name);
      expect([tool.name, tool.annotations?.readOnlyHint === true]).toEqual([
        tool.name,
        effect === "read",
      ]);
      if (tool.annotations?.openWorldHint === true) {
        expect([tool.name, effect]).toEqual([tool.name, "external"]);
      }
    }
  });

  it("tells an Admetos principal what it told the gateway", () => {
    for (const tool of agentCatalog) {
      const d = toolDeclaration(tool.name);
      expect({ name: tool.name, ...tool.annotations }).toMatchObject({
        name: tool.name,
        readOnlyHint: d.effect === "read",
        openWorldHint: d.effect === "external",
        destructiveHint: isIrreversible(d),
      });
    }
    for (const tool of [...agentCatalog, ...personCatalog]) {
      expect([tool.name, tool._meta?.[ADMETOS_SCOPES_META]]).toEqual([
        tool.name,
        admetosScopesFor(toolDeclaration(tool.name).effect),
      ]);
    }
  });

  it("declares deletes destructive and what leaves the org external", () => {
    const by = (effect: string) =>
      manifest.mcp.tools.filter((d) => d.effect === effect).map((d) => d.name);
    for (const name of by("destructive")) {
      expect(name).toMatch(/^(delete|remove)_/);
    }
    for (const name of declared.filter((n) => n.startsWith("delete_"))) {
      expect([name, toolDeclaration(name).effect]).toEqual([name, "destructive"]);
    }
    expect(by("external").sort()).toEqual(["register_webhook", "settle_payment"]);
  });
});

/**
 * Client profiles of kit 0.7.0 that Operate's own endpoint does not meet yet,
 * each with why. Both are decisions, not regressions:
 * - chatgpt-cimd: Operate's authorization server registers clients dynamically
 *   and reads no client ID metadata documents, so ChatGPT registers there
 *   (clients.chatgpt and clients.chatgpt-callback pass).
 * - browser: Operate allows credentials on its CORS answers on purpose
 *   (src/lib/oauth-slash.ts: some browser clients preflight with
 *   credentials: "include"); the kit holds that a bearer-only endpoint never
 *   should. /api/mcp reads no cookie, so a credentialed request gains nothing,
 *   but whether to drop it is the owner's call.
 */
const KNOWN_CLIENT_GAPS: Record<string, { problem: RegExp }> = {
  "clients.chatgpt-cimd": {
    problem: /\/\.well-known\/(oauth-authorization-server|openid-configuration): does not advertise client_id_metadata_document_supported, so this client cannot name itself/g,
  },
  "clients.browser": { problem: /[^;]+: allows credentials; a bearer-only endpoint never should/g },
};

describe("the Admetos conformance kit", () => {
  it("is the build its header names", () => {
    const text = readFileSync(
      join(process.cwd(), "tests/support/admetos-conformance/index.js"),
      "utf8",
    );
    const header = text.match(/^(?:\/\/.*\n)+/)![0];
    expect(header).toMatch(/commit: [0-9a-f]{40}/);
    const hash = /content-sha256: ([0-9a-f]{64})/.exec(header)?.[1];
    const body = text.slice(
      text.indexOf("\n", text.indexOf("content-sha256:")) + 1,
    );
    expect(createHash("sha256").update(body).digest("hex")).toBe(hash);
    expect(typeof kit.runConformance).toBe("function");
  });

  it("passes the manifest and policy rules", async () => {
    // A renamed tool is called under its old name with the new one's
    // arguments (the route rewrites only the name), so the gateway sees it
    // with that schema.
    const byName = new Map(agentCatalog.map((t) => [t.name, t]));
    const aliases = Object.entries(DEPRECATED_TOOL_ALIASES).map(([alias, target]) => ({
      ...byName.get(target)!,
      name: alias,
    }));
    const { results } = await runConformance({
      manifest,
      // What the gateway federates: the agent and the person catalogs.
      mcpTools: async () => [...agentCatalog, ...personCatalog, ...aliases],
      spendingTools: ["settle_payment"],
      mcpEndpoint,
    });
    // The token, webhook, lifecycle and event rules need adapters over
    // Operate's handlers that this file does not build; those behaviours are
    // covered by the admetos-* suites.
    const rules = [
      "manifest.valid",
      "policy.tools-declared",
      "policy.irreversible-declared",
      "policy.spend-declared",
      "policy.environment-declared",
      "policy.declarations-match-tools",
      ...kit.CLIENT_TOOL_RULES,
      ...kit.CLIENT_PROFILE_RULES.filter((id) => !(id in KNOWN_CLIENT_GAPS)),
    ];
    const ran = results.filter((r) => rules.includes(r.id));
    expect(ran.map((r) => r.id).sort()).toEqual([...rules].sort());
    expect(formatResults(ran)).toBe(rules.map((id) => `ok   ${id}`).join("\n"));
    // Each known gap fails for its stated reason and nothing else, so a new problem in
    // that client, or the gap closing, changes this test.
    for (const [id, gap] of Object.entries(KNOWN_CLIENT_GAPS)) {
      const result = results.find((r) => r.id === id);
      expect(result?.ok, id).toBe(false);
      expect(result!.detail!.replace(gap.problem, "").replace(/[;\s]/g, ""), id).toBe("");
    }
  });
});

describe("what a call is declared to touch", () => {
  const declarations = manifest.mcp.tools as ReturnType<typeof toolDeclaration>[];

  it("names the kind of record every target argument holds", () => {
    const targets = declarations.flatMap((d) => (d.target ? [d.target.argument] : []));
    expect(targets.length).toBeGreaterThan(20);
    for (const argument of new Set(targets)) {
      expect([argument, TARGET_KINDS[argument] !== undefined]).toEqual([argument, true]);
    }
  });

  it("checks the same tool both catalogs serve the same way", () => {
    // create_task, update_task and get_task are served to people too: a
    // declared argument must be one both versions take.
    const person = new Map(personCatalog.map((t) => [t.name, t]));
    for (const d of declarations) {
      const theirs = person.get(d.name)?.inputSchema as { properties?: object } | undefined;
      if (!theirs || !d.target) continue;
      expect([d.name, Object.hasOwn(theirs.properties ?? {}, d.target.argument)]).toEqual([d.name, true]);
    }
  });

  it("only ever takes back a call inside Operate, and only by a call that changes something", () => {
    for (const d of declarations) {
      if (typeof d.compensation !== "object") continue;
      expect([d.name, toolDeclaration(d.compensation.tool).effect]).not.toEqual([d.name, "read"]);
      expect([d.name, toolDeclaration(d.compensation.tool).effect]).not.toEqual([d.name, "external"]);
    }
    for (const d of declarations.filter((x) => x.effect === "destructive")) {
      expect([d.name, d.compensation]).toEqual([d.name, "none"]);
    }
  });

  it("reads a target's URN back to the id, and nothing else", () => {
    expect(targetArguments("update_task", { taskId: "urn:admetos:operate:task:k17abc", title: "x" })).toEqual({
      taskId: "k17abc",
      title: "x",
    });
    expect(targetArguments("update_task", { taskId: "k17abc" })).toBeNull();
    // Another kind, another app, a tool with no target: left for the tool to refuse.
    expect(targetArguments("update_task", { taskId: "urn:admetos:operate:project:k17abc" })).toBeNull();
    expect(targetArguments("update_task", { taskId: "urn:admetos:podium:task:k17abc" })).toBeNull();
    expect(targetArguments("create_task", { listId: "urn:admetos:operate:task:k17abc" })).toBeNull();
  });

  it("hands the tool the id when an Admetos agent names its target by URN", async () => {
    mutations.length = 0;
    const res = await route.POST(
      new Request("https://operate.to/api/mcp", {
        method: "POST",
        headers: {
          authorization: "Bearer admetos-agent",
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "complete_task", arguments: { taskId: "urn:admetos:operate:task:k17abc" } },
        }),
      }),
    );
    expect(res.status).toBe(200);
    await res.text();
    expect(mutations).toContainEqual(expect.objectContaining({ taskId: "k17abc" }));
    expect(JSON.stringify(mutations)).not.toContain("urn:admetos");
  });
});
