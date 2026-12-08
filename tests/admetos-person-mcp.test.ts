import { beforeEach, describe, expect, it, vi } from "vitest";
import { convexTest, type TestConvex } from "convex-test";
import schema from "../convex/schema";
import type { FunctionReference } from "convex/server";
import { sha256Hex } from "../convex/_agentAuth";

// The person tools over real MCP: the handler a person's AI client reaches
// through the Admetos gateway, with its Convex client answered by convex-test.

const modules = import.meta.glob("../convex/**/*.*s");
let t: TestConvex<typeof schema>;

vi.mock("convex/browser", () => ({
  ConvexHttpClient: class {
    // The handler passes real function references and their own arguments;
    // this stand-in forwards them untouched.
    query(ref: FunctionReference<"query">, args: Record<string, unknown>) {
      return t.query(ref, args);
    }
    mutation(ref: FunctionReference<"mutation">, args: Record<string, unknown>) {
      return t.mutation(ref, args);
    }
  },
}));
process.env.NEXT_PUBLIC_CONVEX_URL ??= "https://placeholder-000.convex.cloud";

const { personMcpHandler } = await import("../src/lib/admetos/person-mcp");

const TOKEN = "eyJ.person.token";

beforeEach(async () => {
  t = convexTest(schema, modules);
  await t.run(async (ctx) => {
    const now = Date.now();
    await ctx.db.insert("users", {
      clerkId: "usr_ada000001",
      email: "ada@example.com",
      name: "Ada",
    });
    const workspaceId = await ctx.db.insert("workspaces", {
      name: "Acme",
      slug: "acme",
      ownerClerkId: "usr_ada000001",
      admetosOrgId: "org_acme0001",
      createdAt: now,
    });
    await ctx.db.insert("memberships", {
      workspaceId,
      userClerkId: "usr_ada000001",
      role: "owner",
      joinedAt: now,
    });
    await ctx.db.insert("admetosPersonTokens", {
      tokenHash: sha256Hex(TOKEN),
      userClerkId: "usr_ada000001",
      workspaceId,
      scopes: ["context:read"],
      expiresAt: now + 60_000,
      createdAt: now,
    });
  });
});

async function rpc(body: unknown, bearer = TOKEN) {
  const res = await personMcpHandler(
    new Request("https://operate.test/api/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${bearer}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, ...(body as object) }),
    }),
  );
  const text = await res.text();
  const data = text
    .split("\n")
    .find((line) => line.startsWith("data:"))
    ?.slice(5);
  return { status: res.status, json: data ? JSON.parse(data) : text };
}

describe("person MCP tools", () => {
  it("lists the person tools with the scope each needs", async () => {
    const { json } = await rpc({ method: "tools/list", params: {} });
    const tools = json.result.tools as {
      name: string;
      _meta?: Record<string, string[]>;
    }[];
    expect(tools.map((tool) => tool.name)).toContain("whoami");
    const create = tools.find((tool) => tool.name === "create_task")!;
    expect(create._meta?.["com.admetos/scopes"]).toEqual(["context:write"]);
  });

  it("answers whoami as the person", async () => {
    const { json } = await rpc({
      method: "tools/call",
      params: { name: "whoami", arguments: {} },
    });
    const me = JSON.parse(json.result.content[0].text);
    expect(me).toMatchObject({ kind: "person", name: "Ada", canWrite: false });
  });

  it("refuses an unregistered bearer before any tool runs", async () => {
    const { status } = await rpc({ method: "tools/list", params: {} }, "eyJ.x.y");
    expect(status).toBe(401);
  });
});
