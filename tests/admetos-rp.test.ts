import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  exportJWK,
  generateKeyPair,
  SignJWT,
  UnsecuredJWT,
  type CryptoKey,
} from "jose";
import { NextRequest } from "next/server";

// The Admetos relying party from the outside: real route handlers, real
// jose verification, a locally minted EdDSA key behind a stubbed issuer.
// Nothing here touches the network — `fetch` answers from this file.

const ISSUER = "https://accounts.test";
const CLIENT_ID = "operate";
const ORIGIN = "https://operate.test";
const SECRET = "s".repeat(48);

const revoked = new Set<string>();
const revokeCalls: Array<{ sid: string; sub?: string }> = [];
vi.mock("@/lib/admetos/revocations", () => ({
  revokeSession: async (sid: string, sub?: string) => {
    revokeCalls.push({ sid, sub });
    revoked.add(sid);
  },
  isSessionRevoked: async (sid: string | undefined) => !!sid && revoked.has(sid),
  isSigningKeyRetired: async () => false,
}));

process.env.ADMETOS_ISSUER = ISSUER;
process.env.ADMETOS_CLIENT_ID = CLIENT_ID;
process.env.ADMETOS_CLIENT_SECRET = "client-secret-placeholder";
process.env.ADMETOS_SESSION_SECRET = SECRET;

const { GET: login } = await import("../src/app/api/auth/admetos/login/route");
const { GET: callback } = await import(
  "../src/app/api/auth/admetos/callback/route"
);
const { POST: backchannel } = await import(
  "../src/app/api/auth/admetos/backchannel-logout/route"
);
const { GET: token } = await import("../src/app/api/auth/admetos/token/route");
const { resetAdmetosCaches } = await import("../src/lib/admetos/oidc");
const { AUTH_COOKIE, SESSION_COOKIE, openSession, seal, SESSION_MAX_AGE_S } =
  await import("../src/lib/admetos/session");

let signingKey: CryptoKey;
let foreignKey: CryptoKey;
let jwks: { keys: unknown[] };

// What the stubbed token endpoint answers next, and what it was asked.
let tokenAnswer: () => Response;
let tokenRequests: URLSearchParams[] = [];

beforeAll(async () => {
  const pair = await generateKeyPair("EdDSA", { crv: "Ed25519" });
  signingKey = pair.privateKey;
  foreignKey = (await generateKeyPair("EdDSA", { crv: "Ed25519" })).privateKey;
  const jwk = await exportJWK(pair.publicKey);
  jwks = { keys: [{ ...jwk, kid: "k1", alg: "EdDSA", use: "sig" }] };
});

beforeEach(() => {
  resetAdmetosCaches();
  revoked.clear();
  revokeCalls.length = 0;
  tokenRequests = [];
  tokenAnswer = () => Response.json({ error: "unset" }, { status: 500 });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === `${ISSUER}/.well-known/openid-configuration`) {
        return Response.json({
          issuer: ISSUER,
          authorization_endpoint: `${ISSUER}/oauth2/authorize`,
          token_endpoint: `${ISSUER}/oauth2/token`,
          jwks_uri: `${ISSUER}/.well-known/jwks.json`,
          end_session_endpoint: `${ISSUER}/oauth2/end-session`,
        });
      }
      if (url === `${ISSUER}/.well-known/jwks.json`) return Response.json(jwks);
      if (url === `${ISSUER}/oauth2/token`) {
        tokenRequests.push(new URLSearchParams(String(init?.body)));
        return tokenAnswer();
      }
      throw new Error(`unexpected fetch ${url}`);
    }),
  );
});

type Claims = Record<string, unknown>;

async function idToken(
  claims: Claims,
  opts: { key?: CryptoKey; typ?: string; exp?: string } = {},
) {
  return await new SignJWT({ email: "ada@example.com", name: "Ada L", ...claims })
    .setProtectedHeader({ alg: "EdDSA", kid: "k1", typ: opts.typ ?? "JWT" })
    .setIssuer((claims.iss as string) ?? ISSUER)
    .setAudience((claims.aud as string) ?? CLIENT_ID)
    .setSubject((claims.sub as string) ?? "usr_ada00001")
    .setIssuedAt()
    .setExpirationTime(opts.exp ?? "10m")
    .sign(opts.key ?? signingKey);
}

function cookieHeader(cookies: Record<string, string>) {
  return Object.entries(cookies)
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");
}

/** Run /login and return what the callback needs to complete it. */
async function startLogin() {
  const res = await login(
    new NextRequest(`${ORIGIN}/api/auth/admetos/login?redirect_url=/dashboard/inbox`),
  );
  expect(res.status).toBe(303);
  const location = new URL(res.headers.get("location")!);
  expect(location.origin + location.pathname).toBe(`${ISSUER}/oauth2/authorize`);
  expect(location.searchParams.get("code_challenge_method")).toBe("S256");
  expect(location.searchParams.get("redirect_uri")).toBe(
    `${ORIGIN}/api/auth/admetos/callback`,
  );
  const authCookie = res.cookies.get(AUTH_COOKIE)!;
  expect(authCookie.httpOnly).toBe(true);
  expect(authCookie.sameSite).toBe("lax");
  return {
    state: location.searchParams.get("state")!,
    nonce: location.searchParams.get("nonce")!,
    authCookie: authCookie.value,
  };
}

async function runCallback(
  flow: { state: string; authCookie: string },
  state = flow.state,
) {
  return await callback(
    new NextRequest(
      `${ORIGIN}/api/auth/admetos/callback?code=abc&state=${encodeURIComponent(state)}`,
      { headers: { cookie: cookieHeader({ [AUTH_COOKIE]: flow.authCookie }) } },
    ),
  );
}

function expectRejected(res: Response, reason: string) {
  expect(res.status).toBe(303);
  const location = new URL(res.headers.get("location")!);
  expect(location.pathname).toBe("/sign-in");
  expect(location.searchParams.get("error")).toBe(reason);
  const session = (res as unknown as { cookies: { get(n: string): unknown } })
    .cookies.get(SESSION_COOKIE);
  expect(session).toBeUndefined();
}

describe("callback", () => {
  it("signs in with a valid code, state and nonce", async () => {
    const flow = await startLogin();
    const id = await idToken({ nonce: flow.nonce, sid: "sid-1" });
    tokenAnswer = () =>
      Response.json({ id_token: id, refresh_token: "rt-1", access_token: "at" });

    const res = await runCallback(flow);
    expect(res.status).toBe(303);
    expect(new URL(res.headers.get("location")!).pathname).toBe("/dashboard/inbox");
    expect(tokenRequests[0].get("grant_type")).toBe("authorization_code");
    expect(tokenRequests[0].get("code_verifier")).toBeTruthy();

    const session = await openSession(res.cookies.get(SESSION_COOKIE)!.value, SECRET);
    expect(session).toMatchObject({
      sub: "usr_ada00001",
      sid: "sid-1",
      email: "ada@example.com",
      refreshToken: "rt-1",
    });
  });

  it("traces every call to the issuer, one trace per token exchange", async () => {
    const flow = await startLogin();
    const id = await idToken({ nonce: flow.nonce, sid: "sid-1" });
    tokenAnswer = () => Response.json({ id_token: id, refresh_token: "rt-1" });
    resetAdmetosCaches();
    const calls = (fetch as unknown as { mock: { calls: [unknown, RequestInit?][] } }).mock.calls;
    calls.length = 0;
    expect((await runCallback(flow)).status).toBe(303);

    const traced = calls.map(([url, init]) => ({
      path: new URL(String(url)).pathname,
      traceparent: (init?.headers as Record<string, string> | undefined)?.traceparent,
    }));
    expect(traced.map((c) => c.path)).toEqual(
      expect.arrayContaining(["/.well-known/openid-configuration", "/oauth2/token"]),
    );
    for (const c of traced) {
      expect(c.traceparent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
    }
    const traceOf = (path: string) =>
      traced.find((c) => c.path === path)!.traceparent!.split("-")[1];
    // Discovery and the code exchange it served are one trace; spans differ.
    expect(traceOf("/oauth2/token")).toBe(traceOf("/.well-known/openid-configuration"));
    const spans = new Set(traced.map((c) => c.traceparent!.split("-")[2]));
    expect(spans.size).toBe(traced.length);
  });

  it("rejects a state that does not match the one it issued", async () => {
    const flow = await startLogin();
    tokenAnswer = () => Response.json({ id_token: "never-reached" });
    expectRejected(await runCallback(flow, "forged-state"), "state");
    expect(tokenRequests).toHaveLength(0);
  });

  it("rejects a callback with no sign-in in flight", async () => {
    const res = await callback(
      new NextRequest(`${ORIGIN}/api/auth/admetos/callback?code=abc&state=x`),
    );
    expectRejected(res, "state");
  });

  it("rejects an ID token whose nonce is not ours", async () => {
    const flow = await startLogin();
    const id = await idToken({ nonce: "someone-elses" });
    tokenAnswer = () => Response.json({ id_token: id });
    expectRejected(await runCallback(flow), "token");
  });

  it("rejects an ID token from another issuer", async () => {
    const flow = await startLogin();
    const id = await idToken({ nonce: flow.nonce, iss: "https://evil.test" });
    tokenAnswer = () => Response.json({ id_token: id });
    expectRejected(await runCallback(flow), "token");
  });

  it("rejects an ID token minted for another client", async () => {
    const flow = await startLogin();
    const id = await idToken({ nonce: flow.nonce, aud: "some-other-app" });
    tokenAnswer = () => Response.json({ id_token: id });
    expectRejected(await runCallback(flow), "token");
  });

  it("rejects an unsigned ID token", async () => {
    const flow = await startLogin();
    const id = new UnsecuredJWT({ nonce: flow.nonce, email: "ada@example.com" })
      .setIssuer(ISSUER)
      .setAudience(CLIENT_ID)
      .setSubject("usr_ada00001")
      .setIssuedAt()
      .setExpirationTime("10m")
      .encode();
    tokenAnswer = () => Response.json({ id_token: id });
    expectRejected(await runCallback(flow), "token");
  });

  it("rejects an ID token signed by a key the issuer never published", async () => {
    const flow = await startLogin();
    const id = await idToken({ nonce: flow.nonce }, { key: foreignKey });
    tokenAnswer = () => Response.json({ id_token: id });
    expectRejected(await runCallback(flow), "token");
  });
});

const BACKCHANNEL_EVENTS = {
  "http://schemas.openid.net/event/backchannel-logout": {},
};

function logoutRequest(logoutToken: string) {
  return new NextRequest(`${ORIGIN}/api/auth/admetos/backchannel-logout`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ logout_token: logoutToken }).toString(),
  });
}

describe("back-channel logout", () => {
  it("accepts a valid logout token and deny-lists its sid", async () => {
    const lt = await idToken(
      { sid: "sid-9", events: BACKCHANNEL_EVENTS, jti: "j1" },
      { typ: "logout+jwt", exp: "2m" },
    );
    const res = await backchannel(logoutRequest(lt));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(revokeCalls).toEqual([{ sid: "sid-9", sub: "usr_ada00001" }]);
  });

  it("rejects a logout token that carries a nonce", async () => {
    const lt = await idToken(
      { sid: "sid-9", events: BACKCHANNEL_EVENTS, nonce: "n" },
      { typ: "logout+jwt" },
    );
    expect((await backchannel(logoutRequest(lt))).status).toBe(400);
    expect(revokeCalls).toHaveLength(0);
  });

  it("rejects a token whose typ is not logout+jwt", async () => {
    // An ID token replayed at the logout endpoint.
    const lt = await idToken({ sid: "sid-9", events: BACKCHANNEL_EVENTS });
    expect((await backchannel(logoutRequest(lt))).status).toBe(400);
    expect(revokeCalls).toHaveLength(0);
  });

  it("rejects a logout token without the back-channel event", async () => {
    const lt = await idToken({ sid: "sid-9" }, { typ: "logout+jwt" });
    expect((await backchannel(logoutRequest(lt))).status).toBe(400);
  });
});

describe("token route", () => {
  async function sessionCookie(overrides: { exp: number; refreshToken?: string }) {
    const id = await idToken({ sid: "sid-1" });
    return await seal(
      {
        sub: "usr_ada00001",
        sid: "sid-1",
        idToken: id,
        idTokenExp: overrides.exp,
        refreshToken: overrides.refreshToken,
      },
      SECRET,
      SESSION_MAX_AGE_S,
    );
  }

  function tokenRequest(cookie: string, refresh = false) {
    return new NextRequest(
      `${ORIGIN}/api/auth/admetos/token${refresh ? "?refresh=1" : ""}`,
      { headers: { cookie: cookieHeader({ [SESSION_COOKIE]: cookie }) } },
    );
  }

  const now = () => Math.floor(Date.now() / 1000);

  it("hands back the current ID token while it is fresh", async () => {
    const res = await token(tokenRequest(await sessionCookie({ exp: now() + 600 })));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.user.id).toBe("usr_ada00001");
    expect(tokenRequests).toHaveLength(0);
  });

  it("refreshes an expired ID token and rotates the refresh token", async () => {
    const fresh = await idToken({ name: "Ada Lovelace" });
    tokenAnswer = () => Response.json({ id_token: fresh, refresh_token: "rt-2" });

    const res = await token(
      tokenRequest(await sessionCookie({ exp: now() - 5, refreshToken: "rt-1" })),
    );
    expect(res.status).toBe(200);
    expect((await res.json()).idToken).toBe(fresh);
    expect(tokenRequests[0].get("grant_type")).toBe("refresh_token");
    expect(tokenRequests[0].get("refresh_token")).toBe("rt-1");

    const next = await openSession(res.cookies.get(SESSION_COOKIE)!.value, SECRET);
    expect(next).toMatchObject({ refreshToken: "rt-2", name: "Ada Lovelace", sid: "sid-1" });
  });

  it("refuses a refreshed ID token for a different subject", async () => {
    const other = await idToken({ sub: "usr_mallory1" });
    tokenAnswer = () => Response.json({ id_token: other });
    const res = await token(
      tokenRequest(await sessionCookie({ exp: now() - 5, refreshToken: "rt-1" })),
    );
    expect(res.status).toBe(401);
  });

  it("signs out when the issuer refuses the refresh token", async () => {
    tokenAnswer = () => Response.json({ error: "invalid_grant" }, { status: 400 });
    const res = await token(
      tokenRequest(await sessionCookie({ exp: now() - 5, refreshToken: "rt-1" })),
    );
    expect(res.status).toBe(401);
    expect(res.cookies.get(SESSION_COOKIE)!.value).toBe("");
  });

  it("keeps the session when the issuer is briefly unavailable", async () => {
    tokenAnswer = () => new Response("down", { status: 503 });
    const res = await token(
      tokenRequest(await sessionCookie({ exp: now() - 5, refreshToken: "rt-1" })),
    );
    expect(res.status).toBe(503);
    expect(res.cookies.get(SESSION_COOKIE)).toBeUndefined();
  });

  it("gives nothing to a session the issuer logged out", async () => {
    revoked.add("sid-1");
    const res = await token(tokenRequest(await sessionCookie({ exp: now() + 600 })));
    expect(res.status).toBe(401);
  });

  it("gives nothing for a tampered session cookie", async () => {
    const cookie = await sessionCookie({ exp: now() + 600 });
    const [iv, body] = cookie.split(".");
    const flipped = body.slice(0, -2) + (body.endsWith("A") ? "BB" : "AA");
    const res = await token(tokenRequest(`${iv}.${flipped}`));
    expect(res.status).toBe(401);
  });

  it("gives nothing without a session", async () => {
    const res = await token(new NextRequest(`${ORIGIN}/api/auth/admetos/token`));
    expect(res.status).toBe(401);
  });
});
