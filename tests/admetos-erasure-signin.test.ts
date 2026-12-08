import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { exportJWK, generateKeyPair, SignJWT, type CryptoKey } from "jose";
import { convexTest, type TestConvex } from "convex-test";
import { NextRequest } from "next/server";
import schema from "../convex/schema";
import { api } from "../convex/_generated/api";
import {
  ACCOUNTS_PERSON_ERASED,
  ACCOUNTS_SIGNING_KEY_RETIRED,
  FORMER_MEMBER,
  GOVERN_AGENT_STATUS_CHANGED,
  sealSecret,
  secretAad,
  signWebhook,
} from "../convex/_admetosInbound";
import { ADMETOS_APP_AUDIENCE } from "../convex/_admetos";

// ADR 0020 decision 10, through Operate's real sign-in path, and ADR 0028's
// key set: the OIDC routes and the MCP token gate verifying with jose against
// a stubbed issuer, every Convex call answered by convex-test, and Accounts'
// events delivered signed to the real /admetos/events route.

const ISSUER = "https://accounts.test";
const ORIGIN = "https://operate.test";
const ORG = { id: "org_acme0001", slug: "acme", name: "Acme" };
const ADA = "usr_ada000001";
const WEBHOOK_SECRET = "whsec_test_accounts";
const KEY = new Uint8Array(32).fill(7);
const ENV = {
  ADMETOS_ISSUER: ISSUER,
  ADMETOS_CLIENT_ID: "operate",
  ADMETOS_CLIENT_SECRET: "client-secret-placeholder",
  ADMETOS_SESSION_SECRET: "s".repeat(48),
  ADMETOS_AGENT_TOKEN_SECRET: "a".repeat(40),
  ADMETOS_EVENTS_URL: "https://events.test",
  ADMETOS_WEBHOOK_SECRET_KEY: btoa(String.fromCharCode(...KEY)),
  ADMETOS_EVENTS_WEBHOOK_URL: "https://operate.convex.site/admetos/events",
};
const saved: Record<string, string | undefined> = {};
for (const k of Object.keys(ENV)) saved[k] = process.env[k];
Object.assign(process.env, ENV);
afterAll(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

const modules = import.meta.glob("../convex/**/*.*s");
let t: TestConvex<typeof schema>;

vi.mock("@/lib/admetos/revocations", () => ({
  revokeSession: async () => {},
  isSessionRevoked: async (sid: string | undefined, sub: string) =>
    await t.query(api.users.isAdmetosSessionRevoked, { sid, sub }),
  isSigningKeyRetired: async (kid: string) =>
    await t.query(api.users.isAdmetosSigningKeyRetired, { kid }),
}));
vi.mock("@/lib/admetos/agent-registry", () => ({
  registerAgentToken: async (args: Record<string, unknown>) => {
    await t.mutation(
      api.admetosAgents.registerAgentToken,
      args as Parameters<typeof t.mutation<typeof api.admetosAgents.registerAgentToken>>[1],
    );
  },
  registerPersonToken: async (args: Record<string, unknown>) => {
    await t.mutation(
      api.admetosPeople.registerPersonToken,
      args as Parameters<typeof t.mutation<typeof api.admetosPeople.registerPersonToken>>[1],
    );
  },
}));

const { GET: login } = await import("../src/app/api/auth/admetos/login/route");
const { GET: callback } = await import("../src/app/api/auth/admetos/callback/route");
const { GET: tokenRoute } = await import("../src/app/api/auth/admetos/token/route");
const { admetosConfig, resetAdmetosCaches, verifyIdToken, JWKS_CACHE_MAX_AGE_MS, JWKS_COOLDOWN_MS } =
  await import("../src/lib/admetos/oidc");
const { admetosTokenGate, resetAgentTokenCache } = await import("../src/lib/admetos/agent-token");
const { AUTH_COOKIE, SESSION_COOKIE } = await import("../src/lib/admetos/session");

const keys: Record<string, CryptoKey> = {};
let published: string[] = [];
const jwkOf: Record<string, unknown> = {};
let tokenAnswer: () => Response;
let jwksFetches = 0;
let now = Date.now();

beforeAll(async () => {
  for (const kid of ["k1", "k2"]) {
    const pair = await generateKeyPair("ES256");
    keys[kid] = pair.privateKey;
    jwkOf[kid] = { ...(await exportJWK(pair.publicKey)), kid, alg: "ES256", use: "sig" };
  }
});

beforeEach(() => {
  t = convexTest(schema, modules);
  resetAdmetosCaches();
  resetAgentTokenCache();
  published = ["k1", "k2"];
  jwksFetches = 0;
  now = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => now);
  tokenAnswer = () => Response.json({ error: "unset" }, { status: 500 });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === `${ISSUER}/.well-known/openid-configuration`) {
        return Response.json({
          issuer: ISSUER,
          authorization_endpoint: `${ISSUER}/oauth2/authorize`,
          token_endpoint: `${ISSUER}/oauth2/token`,
          jwks_uri: `${ISSUER}/.well-known/jwks.json`,
        });
      }
      if (url === `${ISSUER}/.well-known/jwks.json`) {
        jwksFetches++;
        return Response.json({ keys: published.map((k) => jwkOf[k]) });
      }
      if (url === `${ISSUER}/oauth2/token`) return tokenAnswer();
      throw new Error(`unexpected fetch ${url}`);
    }),
  );
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function idToken(nonce?: string, kid = "k1") {
  return await new SignJWT({
    email: "ada@example.com",
    name: "Ada Lovelace",
    org: { ...ORG, role: "member" },
    sid: "sid-ada",
    ...(nonce ? { nonce } : {}),
  })
    .setProtectedHeader({ alg: "ES256", kid, typ: "JWT" })
    .setIssuer(ISSUER)
    .setAudience(ENV.ADMETOS_CLIENT_ID)
    .setSubject(ADA)
    .setIssuedAt(Math.floor(now / 1000))
    .setExpirationTime(Math.floor(now / 1000) + 600)
    .sign(keys[kid]);
}

async function personToken(kid = "k1") {
  const s = Math.floor(now / 1000);
  return await new SignJWT({
    org: { ...ORG, role: "member" },
    client_id: "mcp-client",
    app: "operate",
    scope: "context:read context:write",
    jti: `jti_${kid}_${s}`,
  })
    .setProtectedHeader({ alg: "ES256", kid, typ: "at+jwt" })
    .setIssuer(ISSUER)
    .setAudience(ADMETOS_APP_AUDIENCE)
    .setSubject(ADA)
    .setIssuedAt(s)
    .setExpirationTime(s + 300)
    .sign(keys[kid]);
}

const gate = (bearer: string) =>
  admetosTokenGate(
    new Request(`${ORIGIN}/api/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${bearer}` },
    }),
  );

/** Login, then the callback answering it. Returns the callback's response. */
async function signIn(kid = "k1") {
  const start = await login(new NextRequest(`${ORIGIN}/api/auth/admetos/login`));
  const location = new URL(start.headers.get("location")!);
  const id = await idToken(location.searchParams.get("nonce")!, kid);
  tokenAnswer = () => Response.json({ id_token: id, refresh_token: "rt-1" });
  return await callback(
    new NextRequest(
      `${ORIGIN}/api/auth/admetos/callback?code=abc&state=${location.searchParams.get("state")}`,
      { headers: { cookie: `${AUTH_COOKIE}=${start.cookies.get(AUTH_COOKIE)!.value}` } },
    ),
  );
}

/** What Convex sees once the browser hands it the session's ID token. */
const asAda = () =>
  t.withIdentity({
    subject: ADA,
    issuer: ISSUER,
    name: "Ada Lovelace",
    email: "ada@example.com",
    org: { ...ORG, role: "member" },
  } as Parameters<typeof t.withIdentity>[0]);

async function deliverAccounts(type: string, data: Record<string, unknown>) {
  const raw = JSON.stringify({
    specversion: "1.0",
    id: `01JERASE${Math.random().toString(36).slice(2, 20).padEnd(18, "0")}`,
    source: "adm://accounts",
    type,
    time: new Date(now).toISOString(),
    datacontenttype: "application/json",
    data,
    orgid: ORG.id,
    actortype: "system",
    actorid: "accounts",
  });
  const res = await t.fetch("/admetos/events", {
    method: "POST",
    headers: {
      "content-type": "application/cloudevents+json",
      "admetos-signature": await signWebhook(WEBHOOK_SECRET, raw, Math.floor(now / 1000)),
    },
    body: raw,
  });
  expect(res.status).toBe(204);
}

async function seedOrg() {
  const sealed = await sealSecret(KEY, WEBHOOK_SECRET, secretAad(ORG.id, "sub_accounts1"));
  await t.run(async (ctx) => {
    await ctx.db.insert("admetosSubscriptions", {
      orgId: ORG.id,
      subscriptionId: "sub_accounts1",
      filter: GOVERN_AGENT_STATUS_CHANGED,
      endpoint: ENV.ADMETOS_EVENTS_WEBHOOK_URL,
      sealedSecret: sealed,
      createdAt: now,
    });
  });
}

describe("an erased person signing in again (ADR 0020 decision 10)", () => {
  it("is refused at the callback, the token route, Convex and the MCP gate, and nothing names them", async () => {
    await seedOrg();
    // Ada signs in the ordinary way: a session, then her profile and membership mirrored from the token.
    const first = await signIn();
    expect(new URL(first.headers.get("location")!).pathname).toBe("/dashboard");
    const session = first.cookies.get(SESSION_COOKIE)!.value;
    await asAda().mutation(api.users.ensureCurrent, {});
    expect(await asAda().query(api.users.current, {})).toMatchObject({
      name: "Ada Lovelace",
      email: "ada@example.com",
    });
    expect((await gate(await personToken())).kind).not.toBe("refused");

    await deliverAccounts(ACCOUNTS_PERSON_ERASED, { org: ORG.id, userId: ADA, by: ADA });

    // A fresh sign-in, with the issuer still vouching for her.
    const again = await signIn();
    const location = new URL(again.headers.get("location")!);
    expect(location.pathname).toBe("/sign-in");
    expect(location.searchParams.get("error")).toBe("account_deleted");
    expect(again.cookies.get(SESSION_COOKIE)).toBeUndefined();

    // The session she already held gets no token, and no name or email back.
    const held = await tokenRoute(
      new NextRequest(`${ORIGIN}/api/auth/admetos/token`, {
        headers: { cookie: `${SESSION_COOKIE}=${session}` },
      }),
    );
    expect(held.status).toBe(401);
    const body = JSON.stringify(await held.json());
    expect(body).not.toContain("Ada");
    expect(body).not.toContain("ada@example.com");

    // An ID token that still carries her id: Convex refuses to fill the
    // profile in again or to act for her.
    await expect(asAda().mutation(api.users.ensureCurrent, {})).rejects.toThrow(
      /This account was deleted/,
    );
    await expect(asAda().mutation(api.mentions.markAllRead, {})).rejects.toThrow(
      /This account was deleted/,
    );
    const row = await asAda().query(api.users.current, {});
    expect(row).toMatchObject({ name: FORMER_MEMBER, email: "" });
    expect(row!.imageUrl).toBeUndefined();

    // Her AI client through the org's gateway.
    const refused = await gate(await personToken());
    expect(refused.kind).toBe("refused");
    if (refused.kind === "refused") {
      expect(refused.response.status).toBe(403);
      const json = JSON.stringify(await refused.response.json());
      expect(json).not.toContain("Ada");
    }
  });
});

describe("the issuer's key set (ADR 0028)", () => {
  const config = () => admetosConfig()!;

  it("trusts a fetched set for two minutes, then fetches it again", async () => {
    await verifyIdToken(await idToken(), config(), {});
    await verifyIdToken(await idToken(), config(), {});
    expect(jwksFetches).toBe(1);
    now += JWKS_CACHE_MAX_AGE_MS + 1000;
    await verifyIdToken(await idToken(), config(), {});
    expect(jwksFetches).toBe(2);
  });

  it("fetches at once for an unknown kid, but at most every 30 seconds", async () => {
    published = ["k1"];
    await verifyIdToken(await idToken(), config(), {});
    published = ["k1", "k2"];
    now += 10_000;
    await expect(verifyIdToken(await idToken(undefined, "k2"), config(), {})).rejects.toThrow();
    expect(jwksFetches).toBe(1);
    now += JWKS_COOLDOWN_MS;
    await verifyIdToken(await idToken(undefined, "k2"), config(), {});
    expect(jwksFetches).toBe(2);
  });

  it("refuses a retired key the moment the event lands, while the issuer still publishes it, and keeps the other", async () => {
    await seedOrg();
    await t.run(async (ctx) => {
      await ctx.db.insert("users", { clerkId: ADA, email: "ada@example.com", name: "Ada" });
    });
    await asAda().mutation(api.users.ensureCurrent, {});
    await verifyIdToken(await idToken(), config(), {});
    expect((await gate(await personToken("k1"))).kind).not.toBe("refused");

    // No data.org: the key is the issuer's, not a workspace's.
    await deliverAccounts(ACCOUNTS_SIGNING_KEY_RETIRED, { kid: "k1" });

    await expect(verifyIdToken(await idToken(), config(), {})).rejects.toThrow();
    now += 1000;
    const refused = await gate(await personToken("k1"));
    expect(refused.kind).toBe("refused");
    expect((await signIn("k1")).headers.get("location")).toContain("error=token");
    await verifyIdToken(await idToken(undefined, "k2"), config(), {});
    expect((await gate(await personToken("k2"))).kind).not.toBe("refused");
  });
});
