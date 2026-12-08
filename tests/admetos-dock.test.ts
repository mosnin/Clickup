import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

// The specialist dock's sign-in, from the outside: the real route handlers
// against a fake agent layer that answers from this file. Nothing here
// touches the network.

const ORIGIN = "https://operate.test";
const AGENTS = "https://agents.test";
const SECRET = "s".repeat(48);
const ORG = "org_acme";
const SUB = "usr_ada";

const deferred: Promise<unknown>[] = [];
vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  // Route handlers run outside a request scope here; run the work now and
  // let the test await it.
  after: (fn: () => unknown) => {
    deferred.push(Promise.resolve(fn()));
  },
}));

const revokedSids = new Set<string>();
vi.mock("@/lib/admetos/revocations", () => ({
  revokeSession: async () => {},
  isSessionRevoked: async (sid: string | undefined) => !!sid && revokedSids.has(sid),
  isSigningKeyRetired: async () => false,
}));

process.env.ADMETOS_ISSUER = "https://accounts.test";
process.env.ADMETOS_CLIENT_ID = "operate";
process.env.ADMETOS_SESSION_SECRET = SECRET;

const { GET: login } = await import("../src/app/api/auth/admetos/dock/login/route");
const { GET: back } = await import("../src/app/api/auth/admetos/dock/return/route");
const { POST: token } = await import("../src/app/api/auth/admetos/dock/token/route");
const { GET: logout } = await import("../src/app/api/auth/admetos/logout/route");
const { SESSION_COOKIE, seal, openSealed } = await import("../src/lib/admetos/session");
const { DOCK_COOKIE, DOCK_FLOW_COOKIE, dockUrl } = await import("../src/lib/admetos/dock");
const { pkceChallenge } = await import("../src/lib/admetos/oidc");

type Hold = { handle: string; accessToken: string; expiresAt: number; sub: string; org: string };
type Flow = { state: string; verifier: string; sub: string; org: string; next: string; silent: boolean };

// ── The fake agent layer ──

type Call = { path: string; body: Record<string, unknown> };
let calls: Call[] = [];
let answer: (path: string, body: Record<string, unknown>) => Response;

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function dockSession(over: Record<string, unknown> = {}) {
  return {
    session: "ds_new",
    accessToken: "at_new",
    expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
    org: ORG,
    person: SUB,
    role: "member",
    app: "operate",
    ...over,
  };
}

beforeEach(() => {
  process.env.AGENTS_PUBLIC_URL = AGENTS;
  calls = [];
  deferred.length = 0;
  revokedSids.clear();
  answer = (path) => {
    if (path === "/auth/session") return json(dockSession());
    if (path === "/auth/session/token") {
      return json({ accessToken: "at_renewed", expiresAt: new Date(Date.now() + 5 * 60_000).toISOString() });
    }
    if (path === "/auth/session/revoke") return new Response(null, { status: 204 });
    return json({ error: "not_found" }, 404);
  };
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.origin !== AGENTS) throw new Error(`unexpected fetch ${url.origin}`);
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    calls.push({ path: url.pathname, body });
    return answer(url.pathname, body);
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

// ── Helpers ──

async function sessionCookie(over: Record<string, unknown> = {}) {
  return await seal(
    {
      sub: SUB,
      sid: "sid_1",
      org: { id: ORG, slug: "acme", name: "Acme", role: "member" },
      idToken: "id-token",
      idTokenExp: Math.floor(Date.now() / 1000) + 600,
      ...over,
    },
    SECRET,
    600,
  );
}

function cookieHeader(cookies: Record<string, string>) {
  return Object.entries(cookies)
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");
}

function request(path: string, cookies: Record<string, string>, method = "GET") {
  return new NextRequest(`${ORIGIN}${path}`, {
    method,
    headers: { cookie: cookieHeader(cookies) },
  });
}

async function holdCookie(over: Partial<Hold> = {}) {
  const hold: Hold = {
    handle: "ds_held",
    accessToken: "at_held",
    expiresAt: Date.now() + 4 * 60_000,
    sub: SUB,
    org: ORG,
    ...over,
  };
  return await seal(hold, SECRET, 3600);
}

async function startFlow(next = "/dashboard/l/l1") {
  const res = await login(
    request(`/api/auth/admetos/dock/login?next=${encodeURIComponent(next)}`, {
      [SESSION_COOKIE]: await sessionCookie(),
    }),
  );
  const flowCookie = res.cookies.get(DOCK_FLOW_COOKIE)!.value;
  const flow = (await openSealed<Flow>(flowCookie, SECRET))!;
  return { res, flowCookie, flow };
}

// ── Tests ──

describe("the dock sign-in starts", () => {
  it("with PKCE S256, state, the session's org as the hint, and silently", async () => {
    const { res, flow } = await startFlow();
    expect(res.status).toBe(303);
    const target = new URL(res.headers.get("location")!);
    expect(`${target.origin}${target.pathname}`).toBe(`${AGENTS}/auth/login`);
    const q = target.searchParams;
    expect(q.get("app")).toBe("operate");
    expect(q.get("return_to")).toBe(`${ORIGIN}/api/auth/admetos/dock/return`);
    expect(q.get("state")).toBe(flow.state);
    expect(q.get("code_challenge")).toBe(await pkceChallenge(flow.verifier));
    expect(q.get("code_challenge")).toHaveLength(43);
    expect(q.get("code_challenge_method")).toBe("S256");
    expect(q.get("org_hint")).toBe(ORG);
    expect(q.get("prompt")).toBe("none");
    expect(flow).toMatchObject({ sub: SUB, org: ORG, next: "/dashboard/l/l1", silent: true });
    const cookie = res.cookies.get(DOCK_FLOW_COOKIE)!;
    expect(cookie.httpOnly).toBe(true);
    expect(cookie.path).toBe("/api/auth/admetos/dock");
    // The verifier never leaves the server.
    expect(res.headers.get("location")).not.toContain(flow.verifier);
  });

  it("only ever returns to a path on Operate", async () => {
    const { flow } = await startFlow("//evil.example/x");
    expect(flow.next).toBe("/dashboard");
  });

  it("is off without AGENTS_PUBLIC_URL, an Admetos session or an org", async () => {
    delete process.env.AGENTS_PUBLIC_URL;
    const off = await login(request("/api/auth/admetos/dock/login", { [SESSION_COOKIE]: await sessionCookie() }));
    expect(off.status).toBe(404);
    process.env.AGENTS_PUBLIC_URL = AGENTS;
    expect((await login(request("/api/auth/admetos/dock/login", {}))).status).toBe(404);
    const noOrg = await login(
      request("/api/auth/admetos/dock/login", { [SESSION_COOKIE]: await sessionCookie({ org: undefined }) }),
    );
    expect(noOrg.status).toBe(404);
  });

  it("refuses an agent layer that is not https (except on loopback)", () => {
    expect(dockUrl({ AGENTS_PUBLIC_URL: "https://agents.test/" })).toBe("https://agents.test");
    expect(dockUrl({ AGENTS_PUBLIC_URL: "http://agents.test" })).toBeNull();
    expect(dockUrl({ AGENTS_PUBLIC_URL: "http://localhost:8790" })).toBe("http://localhost:8790");
    expect(dockUrl({ AGENTS_PUBLIC_URL: "https://user:pw@agents.test" })).toBeNull();
    expect(dockUrl({})).toBeNull();
  });
});

describe("back from the agent layer", () => {
  async function returnWith(params: Record<string, string>, cookies: Record<string, string>) {
    const qs = new URLSearchParams(params).toString();
    return await back(request(`/api/auth/admetos/dock/return?${qs}`, cookies));
  }

  it("redeems the code once with the verifier and seals the handle server-side", async () => {
    const { flow, flowCookie } = await startFlow();
    const res = await returnWith(
      { dock_code: "dc_1", state: flow.state },
      { [SESSION_COOKIE]: await sessionCookie(), [DOCK_FLOW_COOKIE]: flowCookie },
    );
    expect(calls).toEqual([{ path: "/auth/session", body: { code: "dc_1", codeVerifier: flow.verifier } }]);
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe(`${ORIGIN}/dashboard/l/l1?dock=on`);
    const dock = res.cookies.get(DOCK_COOKIE)!;
    expect(dock.httpOnly).toBe(true);
    expect(dock.path).toBe("/api/auth/admetos");
    expect(dock.value).not.toContain("ds_new");
    expect(dock.value).not.toContain("at_new");
    expect(await openSealed<Hold>(dock.value, SECRET)).toMatchObject({
      handle: "ds_new",
      accessToken: "at_new",
      sub: SUB,
      org: ORG,
    });
    expect(res.cookies.get(DOCK_FLOW_COOKIE)!.value).toBe("");
  });

  it("refuses a state that does not match, without redeeming", async () => {
    const { flowCookie } = await startFlow();
    const res = await returnWith(
      { dock_code: "dc_1", state: "forged" },
      { [SESSION_COOKIE]: await sessionCookie(), [DOCK_FLOW_COOKIE]: flowCookie },
    );
    expect(res.headers.get("location")).toContain("dock=failed");
    expect(calls).toEqual([]);
    expect(res.cookies.get(DOCK_COOKIE)).toBeUndefined();
  });

  it("refuses when the Operate session changed person mid-flight", async () => {
    const { flow, flowCookie } = await startFlow();
    const res = await returnWith(
      { dock_code: "dc_1", state: flow.state },
      { [SESSION_COOKIE]: await sessionCookie({ sub: "usr_eve" }), [DOCK_FLOW_COOKIE]: flowCookie },
    );
    expect(res.headers.get("location")).toContain("dock=failed");
    expect(calls).toEqual([]);
  });

  it("asks out loud once when the silent attempt needs the person", async () => {
    const { flow, flowCookie } = await startFlow();
    const res = await returnWith(
      { dock_error: "login_required", state: flow.state },
      { [SESSION_COOKIE]: await sessionCookie(), [DOCK_FLOW_COOKIE]: flowCookie },
    );
    const target = new URL(res.headers.get("location")!);
    expect(target.pathname).toBe("/auth/login");
    expect(target.searchParams.get("prompt")).toBeNull();
    const loud = (await openSealed<Flow>(res.cookies.get(DOCK_FLOW_COOKIE)!.value, SECRET))!;
    expect(loud.silent).toBe(false);
    expect(loud.state).not.toBe(flow.state);
    expect(target.searchParams.get("state")).toBe(loud.state);
    expect(target.searchParams.get("code_challenge")).toBe(await pkceChallenge(loud.verifier));

    // And not again.
    const again = await returnWith(
      { dock_error: "login_required", state: loud.state },
      { [SESSION_COOKIE]: await sessionCookie(), [DOCK_FLOW_COOKIE]: res.cookies.get(DOCK_FLOW_COOKIE)!.value },
    );
    expect(again.headers.get("location")).toContain("dock=failed");
  });

  it("says cancelled when the person declined", async () => {
    const { flow, flowCookie } = await startFlow();
    const res = await returnWith(
      { dock_error: "access_denied", state: flow.state },
      { [SESSION_COOKIE]: await sessionCookie(), [DOCK_FLOW_COOKIE]: flowCookie },
    );
    expect(res.headers.get("location")).toBe(`${ORIGIN}/dashboard/l/l1?dock=cancelled`);
  });

  for (const [what, over] of [
    ["another org", { org: "org_other" }],
    ["another person", { person: "usr_eve" }],
    ["another app", { app: "podium" }],
  ] as const) {
    it(`revokes a session for ${what} instead of keeping it`, async () => {
      answer = (path) =>
        path === "/auth/session" ? json(dockSession(over)) : new Response(null, { status: 204 });
      const { flow, flowCookie } = await startFlow();
      const res = await returnWith(
        { dock_code: "dc_1", state: flow.state },
        { [SESSION_COOKIE]: await sessionCookie(), [DOCK_FLOW_COOKIE]: flowCookie },
      );
      expect(res.headers.get("location")).toContain("dock=failed");
      expect(res.cookies.get(DOCK_COOKIE)).toBeUndefined();
      expect(calls.at(-1)).toEqual({ path: "/auth/session/revoke", body: { session: "ds_new" } });
    });
  }

  it("fails cleanly when the code was already used", async () => {
    answer = () => json({ error: "invalid_code" }, 400);
    const { flow, flowCookie } = await startFlow();
    const res = await returnWith(
      { dock_code: "dc_1", state: flow.state },
      { [SESSION_COOKIE]: await sessionCookie(), [DOCK_FLOW_COOKIE]: flowCookie },
    );
    expect(res.headers.get("location")).toContain("dock=failed");
    expect(res.cookies.get(DOCK_COOKIE)).toBeUndefined();
  });

  it("revokes the session it replaces", async () => {
    const { flow, flowCookie } = await startFlow();
    await returnWith(
      { dock_code: "dc_1", state: flow.state },
      {
        [SESSION_COOKIE]: await sessionCookie(),
        [DOCK_FLOW_COOKIE]: flowCookie,
        [DOCK_COOKIE]: await holdCookie({ handle: "ds_old" }),
      },
    );
    expect(calls.map((c) => c.path)).toEqual(["/auth/session", "/auth/session/revoke"]);
    expect(calls[1].body).toEqual({ session: "ds_old" });
  });
});

describe("the browser's token", () => {
  async function ask(cookies: Record<string, string>) {
    return await token(request("/api/auth/admetos/dock/token", cookies, "POST"));
  }

  it("is off without the dock configured or an Admetos org", async () => {
    expect((await ask({})).status).toBe(404);
    delete process.env.AGENTS_PUBLIC_URL;
    expect((await ask({ [SESSION_COOKIE]: await sessionCookie() })).status).toBe(404);
  });

  it("says signed out, with the org, when nothing is held", async () => {
    const res = await ask({ [SESSION_COOKIE]: await sessionCookie() });
    expect(await res.json()).toEqual({ signedIn: false, org: ORG });
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("hands back a token with time on it without asking the agent layer", async () => {
    const res = await ask({ [SESSION_COOKIE]: await sessionCookie(), [DOCK_COOKIE]: await holdCookie() });
    const body = await res.json();
    expect(body).toMatchObject({ signedIn: true, org: ORG, url: AGENTS, accessToken: "at_held" });
    expect(JSON.stringify(body)).not.toContain("ds_held");
    expect(calls).toEqual([]);
  });

  it("renews when under a minute is left and keeps the new token", async () => {
    const res = await ask({
      [SESSION_COOKIE]: await sessionCookie(),
      [DOCK_COOKIE]: await holdCookie({ expiresAt: Date.now() + 30_000 }),
    });
    expect((await res.json()).accessToken).toBe("at_renewed");
    expect(calls).toEqual([{ path: "/auth/session/token", body: { session: "ds_held" } }]);
    const held = await openSealed<Hold>(res.cookies.get(DOCK_COOKIE)!.value, SECRET);
    expect(held).toMatchObject({ handle: "ds_held", accessToken: "at_renewed" });
    expect(held!.expiresAt).toBeGreaterThan(Date.now() + 4 * 60_000);
  });

  it("drops the session on 401: sign in again", async () => {
    answer = () => json({ error: "signin_required" }, 401);
    const res = await ask({
      [SESSION_COOKIE]: await sessionCookie(),
      [DOCK_COOKIE]: await holdCookie({ expiresAt: Date.now() + 10_000 }),
    });
    expect(await res.json()).toEqual({ signedIn: false, org: ORG });
    expect(res.cookies.get(DOCK_COOKIE)!.value).toBe("");
  });

  it("retries a 503, then tells the browser to retry and keeps the session", async () => {
    let n = 0;
    answer = () => (++n < 3 ? json({ error: "unavailable" }, 503) : json({ accessToken: "at_late", expiresAt: new Date(Date.now() + 300_000).toISOString() }));
    const ok = await ask({
      [SESSION_COOKIE]: await sessionCookie(),
      [DOCK_COOKIE]: await holdCookie({ expiresAt: Date.now() + 10_000 }),
    });
    expect((await ok.json()).accessToken).toBe("at_late");
    expect(n).toBe(3);

    answer = () => json({ error: "unavailable" }, 503);
    const down = await ask({
      [SESSION_COOKIE]: await sessionCookie(),
      [DOCK_COOKIE]: await holdCookie({ expiresAt: Date.now() + 10_000 }),
    });
    expect(down.status).toBe(503);
    expect(down.cookies.get(DOCK_COOKIE)).toBeUndefined();
  });

  it("shares one renewal between tabs asking together", async () => {
    const cookies = {
      [SESSION_COOKIE]: await sessionCookie(),
      [DOCK_COOKIE]: await holdCookie({ expiresAt: Date.now() + 10_000 }),
    };
    // A renewal that takes a moment, as a real one does.
    const slow = answer;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      calls.push({ path: url.pathname, body: JSON.parse(String(init?.body)) });
      await new Promise((r) => setTimeout(r, 30));
      return slow(url.pathname, {});
    });
    await Promise.all([ask(cookies), ask(cookies), ask(cookies)]);
    expect(calls.filter((c) => c.path === "/auth/session/token")).toHaveLength(1);
  });

  it("never serves a session held for another person or org", async () => {
    for (const over of [{ sub: "usr_eve" }, { org: "org_other" }]) {
      const res = await ask({ [SESSION_COOKIE]: await sessionCookie(), [DOCK_COOKIE]: await holdCookie(over) });
      expect(await res.json()).toEqual({ signedIn: false, org: ORG });
      expect(res.cookies.get(DOCK_COOKIE)!.value).toBe("");
    }
  });

  it("gives nothing to an Operate session the issuer logged out", async () => {
    revokedSids.add("sid_1");
    const res = await ask({ [SESSION_COOKIE]: await sessionCookie(), [DOCK_COOKIE]: await holdCookie() });
    expect(res.status).toBe(401);
  });
});

describe("signing out", () => {
  it("revokes the dock session at the agent layer and clears it here", async () => {
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.origin !== AGENTS) return new Response("down", { status: 500 });
      calls.push({ path: url.pathname, body: JSON.parse(String(init?.body)) });
      return new Response(null, { status: 204 });
    });
    const res = await logout(
      request("/api/auth/admetos/logout", {
        [SESSION_COOKIE]: await sessionCookie(),
        [DOCK_COOKIE]: await holdCookie(),
      }),
    );
    await Promise.all(deferred);
    expect(calls).toEqual([{ path: "/auth/session/revoke", body: { session: "ds_held" } }]);
    expect(res.cookies.get(DOCK_COOKIE)!.value).toBe("");
    expect(res.cookies.get(SESSION_COOKIE)!.value).toBe("");
  });
});
