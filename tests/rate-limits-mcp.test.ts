import { describe, expect, it, vi } from "vitest";

// /api/mcp's wire answers under ADR 0062: an address that has spent its
// failing credentials gets a JSON-RPC 429 with Retry-After instead of
// another 401, and a body over 1 MiB is never read. Convex is mocked: what
// matters here is what the route sends it and how it answers.

const sent: Record<string, unknown>[] = [];
vi.mock("@/lib/admetos/agent-token", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  admetosTokenGate: async () => ({ kind: "operate" }),
}));
vi.mock("convex/browser", () => ({
  ConvexHttpClient: class {
    async query() {
      return null;
    }
    async mutation(_ref: unknown, args: Record<string, unknown>) {
      sent.push(args);
      if (String(args.apiKey).startsWith("cua_spent")) return { refused: true, retryAfterSeconds: 42 };
      return { refused: true };
    }
  },
}));
process.env.NEXT_PUBLIC_CONVEX_URL ??= "https://placeholder-000.convex.cloud";

const route = await import("../src/app/api/[transport]/route");

function call(bearer: string, body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })) {
  return route.POST(
    new Request("https://operate.to/api/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${bearer}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "x-forwarded-for": "198.51.100.77",
      },
      body,
    }),
  );
}

describe("/api/mcp and failing credentials", () => {
  it("sends the caller's address with the credential", async () => {
    const res = await call("cua_wrong");
    expect(res.status).toBe(401);
    expect(sent.at(-1)).toMatchObject({ clientIp: "198.51.100.77" });
  });

  it("answers a spent address with a JSON-RPC 429 and Retry-After", async () => {
    const res = await call("cua_spent_guess");
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("42");
    expect(await res.json()).toMatchObject({ jsonrpc: "2.0", error: { code: -32029, data: { error: "rate_limited", retryAfter: 42 } } });
  });

  it("reads no body over 1 MiB", async () => {
    const before = sent.length;
    const res = await call("cua_wrong", "x".repeat(1024 * 1024 + 1));
    expect(res.status).toBe(413);
    expect(sent.length).toBe(before);
  });
});
