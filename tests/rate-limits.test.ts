import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { convexTest } from "convex-test";
import schema from "../convex/schema";
import { api } from "../convex/_generated/api";
import { sha256Hex } from "../convex/_agentAuth";
import {
  CREDENTIAL_FAILURE_RULE,
  DCR_REGISTRATION_RULE,
  retryAfterSeconds,
} from "../convex/_rateLimit";
import {
  addressBucket,
  cappedRequest,
  clientAddress,
  OAUTH_BODY_CAP,
  rateLimited,
} from "../src/lib/rate-limit";

// Operate's side of ADR 0062: every refusal for rate is a 429 with
// Retry-After and `rate_limited`, a flood of failing credentials is bounded
// per address in Convex (so every serverless instance shares the count),
// and no OAuth body over 16 KiB is read.

const modules = import.meta.glob("../convex/**/*.*s");

let backend: ReturnType<typeof convexTest> | null = null;
vi.mock("@/lib/oauth-server", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../src/lib/oauth-server")>();
  return {
    ...actual,
    oauthConvexClient: () => ({
      query: (reference: unknown, args: unknown) =>
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        backend!.query(reference as any, args as any),
      mutation: (reference: unknown, args: unknown) =>
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        backend!.mutation(reference as any, args as any),
    }),
  };
});
const { POST: token } = await import("../src/app/oauth/token/route");
const { POST: register } = await import("../src/app/oauth/register/route");

// Ten seconds into a minute, so a test never straddles a window edge.
const NOW = Date.UTC(2026, 11, 8, 12, 0, 10);
const KEY = "cua_valid_key_for_rate_limits";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  delete process.env.DEVICE_PROXY_SECRET;
  process.env.NEXT_PUBLIC_APP_URL = "https://operate.to";
});
afterEach(() => {
  vi.useRealTimers();
  delete process.env.DEVICE_PROXY_SECRET;
  backend = null;
});

async function setup() {
  const t = convexTest(schema, modules);
  backend = t;
  await t.run(async (ctx) => {
    const workspaceId = await ctx.db.insert("workspaces", {
      name: "Limits",
      slug: "limits",
      ownerClerkId: "owner",
      createdAt: NOW,
    });
    const agentId = await ctx.db.insert("agents", {
      name: "Limited Agent",
      parentType: "workspace",
      parentId: workspaceId,
      status: "active",
      role: "member",
      createdByClerkId: "owner",
      createdAt: NOW,
    });
    await ctx.db.insert("agentKeys", {
      agentId,
      keyHash: sha256Hex(KEY),
      keyPrefix: KEY.slice(0, 12),
      createdAt: NOW,
    });
  });
  return t;
}

async function spend(t: ReturnType<typeof convexTest>, clientIp: string, proxySecret?: string) {
  const answers = [];
  for (let i = 0; i < CREDENTIAL_FAILURE_RULE.limit; i++) {
    answers.push(
      await t.mutation(api.agentApi.connectFrom, {
        apiKey: `cua_guess_${i}`,
        clientIp,
        ...(proxySecret ? { proxySecret } : {}),
      }),
    );
  }
  return answers;
}

describe("the refusal", () => {
  it("is a 429 with Retry-After and the same wait in the body", async () => {
    const res = rateLimited(12.4);
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("13");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toMatchObject({ error: "rate_limited", retryAfter: 13 });
    const rpc = await rateLimited(3, { rpcId: null }).json();
    expect(rpc).toMatchObject({ jsonrpc: "2.0", id: null, error: { code: -32029, data: { error: "rate_limited", retryAfter: 3 } } });
  });

  it("tells the caller exactly how long is left in the window", () => {
    expect(retryAfterSeconds(CREDENTIAL_FAILURE_RULE, NOW)).toBe(50);
    expect(retryAfterSeconds(DCR_REGISTRATION_RULE, NOW)).toBe(590);
  });

  it("counts an IPv6 caller by its /64 and reads Vercel's forwarded address", () => {
    expect(addressBucket("2001:db8:1:2:aaaa::1")).toBe("2001:db8:1:2::/64");
    expect(addressBucket("2001:db8:1:2:bbbb::9")).toBe("2001:db8:1:2::/64");
    expect(addressBucket("::ffff:203.0.113.7")).toBe("203.0.113.7");
    const req = new Request("https://operate.to/x", { headers: { "x-forwarded-for": "198.51.100.4, 10.0.0.1" } });
    expect(clientAddress(req)).toBe("198.51.100.4");
  });
});

describe("failing credentials on /api/mcp", () => {
  it("connects a valid key and refuses a made-up one without throwing", async () => {
    const t = await setup();
    expect(await t.mutation(api.agentApi.connectFrom, { apiKey: KEY, clientIp: "198.51.100.1" })).toMatchObject({ name: "Limited Agent" });
    expect(await t.mutation(api.agentApi.connectFrom, { apiKey: "cua_nope", clientIp: "198.51.100.1" })).toEqual({ refused: true });
  });

  it("answers the wait once an address has spent its failures", async () => {
    const t = await setup();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const answers = await spend(t, "198.51.100.2");
    await t.mutation(api.agentApi.connectFrom, { apiKey: "cua_again", clientIp: "198.51.100.2" });
    const tripped = warn.mock.calls.map((c) => String(c[0])).filter((l) => l.includes("ratelimit.tripped"));
    // Once per window, naming the class and surface and never the address.
    expect(tripped).toEqual([JSON.stringify({ event: "ratelimit.tripped", class: "credential_failure", surface: "mcp" })]);
    warn.mockRestore();
    expect(answers.every((a) => "refused" in a && a.retryAfterSeconds === undefined)).toBe(true);
    expect(await t.mutation(api.agentApi.connectFrom, { apiKey: "cua_one_more", clientIp: "198.51.100.2" })).toEqual({ refused: true, retryAfterSeconds: 50 });
    // Another address has its own budget.
    expect(await t.mutation(api.agentApi.connectFrom, { apiKey: "cua_elsewhere", clientIp: "198.51.100.3" })).toEqual({ refused: true });
    // The next window starts afresh.
    vi.setSystemTime(NOW + 60_000);
    expect(await t.mutation(api.agentApi.connectFrom, { apiKey: "cua_later", clientIp: "198.51.100.2" })).toEqual({ refused: true });
  });

  it("never turns away a valid key for an address it cannot verify", async () => {
    const t = await setup();
    await spend(t, "198.51.100.4");
    expect(await t.mutation(api.agentApi.connectFrom, { apiKey: KEY, clientIp: "198.51.100.4" })).toMatchObject({ name: "Limited Agent" });
  });

  it("connects a valid key from a verified address that spent its failures", async () => {
    // One address shared by many agents (an office, a carrier NAT): one of them loops on a revoked key.
    process.env.DEVICE_PROXY_SECRET = "route-secret";
    const t = await setup();
    await spend(t, "198.51.100.5", "route-secret");
    expect(await t.mutation(api.agentApi.connectFrom, { apiKey: "cua_still_wrong", clientIp: "198.51.100.5", proxySecret: "route-secret" })).toEqual({ refused: true, retryAfterSeconds: 50 });
    expect(await t.mutation(api.agentApi.connectFrom, { apiKey: KEY, clientIp: "198.51.100.5", proxySecret: "route-secret" })).toMatchObject({ name: "Limited Agent" });
    // Someone claiming that address without the secret counts in the shared unverified bucket instead.
    expect(await t.mutation(api.agentApi.connectFrom, { apiKey: "cua_claimed", clientIp: "198.51.100.5" })).toEqual({ refused: true });
  });
});

describe("/oauth/token", () => {
  function refresh(i: number) {
    return token(
      new Request("https://operate.to/oauth/token", {
        method: "POST",
        headers: { "x-forwarded-for": "203.0.113.9" },
        body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: `opr_guess_${i}`, client_id: "opc_none" }),
      }),
    );
  }

  it("answers 429 with Retry-After once an address has spent its refused grants", async () => {
    await setup();
    for (let i = 0; i < CREDENTIAL_FAILURE_RULE.limit; i++) {
      expect((await refresh(i)).status).toBe(400);
    }
    const refused = await refresh(999);
    expect(refused.status).toBe(429);
    expect(refused.headers.get("retry-after")).toBe("50");
    expect(await refused.json()).toMatchObject({ error: "rate_limited", retryAfter: 50 });
  });

  it("reads no body over 16 KiB", async () => {
    await setup();
    const res = await token(
      new Request("https://operate.to/oauth/token", {
        method: "POST",
        body: "grant_type=refresh_token&refresh_token=" + "a".repeat(OAUTH_BODY_CAP),
      }),
    );
    expect(res.status).toBe(413);
  });
});

describe("/oauth/register", () => {
  it("answers 429 with the window's remaining time once an address has registered its fill", async () => {
    await setup();
    const one = () =>
      register(
        new Request("https://operate.to/oauth/register", {
          method: "POST",
          headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.10" },
          body: JSON.stringify({ client_name: "Probe", redirect_uris: ["https://claude.ai/api/mcp/auth_callback"] }),
        }),
      );
    for (let i = 0; i < DCR_REGISTRATION_RULE.limit; i++) expect((await one()).status).toBe(201);
    const refused = await one();
    expect(refused.status).toBe(429);
    expect(refused.headers.get("retry-after")).toBe("590");
    expect(await refused.json()).toMatchObject({ error: "rate_limited", retryAfter: 590 });
  });
});

describe("cappedRequest", () => {
  it("passes a body within the cap and refuses one past it whatever Content-Length says", async () => {
    const ok = await cappedRequest(new Request("https://x/", { method: "POST", body: "abc" }), 3);
    expect(await ok!.text()).toBe("abc");
    const stream = new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode("abcd"));
        c.close();
      },
    });
    // @ts-expect-error duplex is required by undici for a stream body
    const lying = new Request("https://x/", { method: "POST", body: stream, duplex: "half" });
    expect(await cappedRequest(lying, 3)).toBeNull();
  });
});
