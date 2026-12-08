import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { exportJWK, generateKeyPair, SignJWT, type CryptoKey } from "jose";
import { convexTest } from "convex-test";
import schema from "../convex/schema";
import { api } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { sha256Hex } from "../convex/_agentAuth";
import {
  ADMETOS_AGENT_SCOPES,
  ADMETOS_APP_AUDIENCE,
  ADMETOS_APP_ID,
} from "../convex/_admetos";
import manifest from "../public/.well-known/admetos-app.json";

// Admetos agent tokens on /api/mcp, end to end and offline: a locally minted
// ES256 key behind a stubbed issuer, the real gate (jose verification), and
// the registration routed into convex-test, then the token used as `apiKey`
// against the real agentApi functions.

const ISSUER = "https://accounts.test";
const SECRET = "a".repeat(40);
const ORG = { id: "org_acme0001", slug: "acme", name: "Acme" };
const AGENT = { id: "agt_research01", name: "research-bot" };

const saved = {
  issuer: process.env.ADMETOS_ISSUER,
  secret: process.env.ADMETOS_AGENT_TOKEN_SECRET,
};
process.env.ADMETOS_ISSUER = ISSUER;
process.env.ADMETOS_AGENT_TOKEN_SECRET = SECRET;
afterAll(() => {
  if (saved.issuer === undefined) delete process.env.ADMETOS_ISSUER;
  else process.env.ADMETOS_ISSUER = saved.issuer;
  if (saved.secret === undefined) delete process.env.ADMETOS_AGENT_TOKEN_SECRET;
  else process.env.ADMETOS_AGENT_TOKEN_SECRET = saved.secret;
});

const modules = import.meta.glob("../convex/**/*.*s");
let t: ReturnType<typeof convexTest>;

// The gate's one Convex call, answered by this test's deployment.
// The key set asks Convex whether Admetos retired a key; so does this one.
vi.mock("@/lib/admetos/revocations", () => ({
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

const { admetosTokenGate, resetAgentTokenCache } = await import(
  "../src/lib/admetos/agent-token"
);
const { resetAdmetosCaches } = await import("../src/lib/admetos/oidc");

let signingKey: CryptoKey;
let foreignKey: CryptoKey;
let jwks: { keys: unknown[] };

beforeAll(async () => {
  const pair = await generateKeyPair("ES256");
  signingKey = pair.privateKey;
  foreignKey = (await generateKeyPair("ES256")).privateKey;
  const jwk = await exportJWK(pair.publicKey);
  jwks = { keys: [{ ...jwk, kid: "k1", alg: "ES256", use: "sig" }] };
});

beforeEach(() => {
  t = convexTest(schema, modules);
  resetAdmetosCaches();
  resetAgentTokenCache();
  process.env.ADMETOS_AGENT_TOKEN_SECRET = SECRET;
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
      if (url === `${ISSUER}/.well-known/jwks.json`) return Response.json(jwks);
      throw new Error(`unexpected fetch ${url}`);
    }),
  );
});

let jtiCounter = 0;
async function mint(
  opts: {
    claims?: Record<string, unknown>;
    scope?: string;
    agent?: { id: string; name: string };
    key?: CryptoKey;
    iss?: string;
    aud?: string | string[];
    iat?: number;
    exp?: number;
    typ?: string;
  } = {},
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const agent = opts.agent ?? AGENT;
  const iat = opts.iat ?? now;
  return await new SignJWT({
    org: { ...ORG, role: "agent" },
    agent,
    client_id: "govern-web",
    app: "govern",
    scope: opts.scope ?? "context:read context:write",
    jti: `jti_${++jtiCounter}_${Math.random().toString(36).slice(2)}`,
    ...opts.claims,
  })
    .setProtectedHeader({ alg: "ES256", kid: "k1", typ: opts.typ ?? "at+jwt" })
    .setIssuer(opts.iss ?? ISSUER)
    .setAudience(opts.aud ?? ADMETOS_APP_AUDIENCE)
    .setSubject(`agent:${agent.id}`)
    .setIssuedAt(iat)
    .setExpirationTime(opts.exp ?? iat + 300)
    .sign(opts.key ?? signingKey);
}

function mcpRequest(bearer: string): Request {
  return new Request("https://operate.test/api/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${bearer}` },
  });
}

// The refusal to send, or null when the request goes through.
async function gate(bearer: string) {
  const result = await admetosTokenGate(mcpRequest(bearer));
  return result.kind === "refused" ? result.response : null;
}

async function refusal(bearer: string) {
  const res = await gate(bearer);
  expect(res).not.toBeNull();
  return { status: res!.status, body: (await res!.json()) as { error: string; error_description: string } };
}

async function seedWorkspace(
  extra: { suspendedAt?: number; admetosOrgId?: string | null } = {},
): Promise<Id<"workspaces">> {
  return await t.run(async (ctx) =>
    ctx.db.insert("workspaces", {
      name: ORG.name,
      slug: ORG.slug,
      ownerClerkId: "usr_owner001",
      createdAt: Date.now(),
      ...(extra.admetosOrgId === null
        ? {}
        : { admetosOrgId: extra.admetosOrgId ?? ORG.id }),
      ...(extra.suspendedAt ? { suspendedAt: extra.suspendedAt } : {}),
    }),
  );
}

async function agents() {
  return await t.run(async (ctx) => ctx.db.query("agents").collect());
}

async function setRole(role: "member" | "readonly") {
  await t.run(async (ctx) => {
    const [a] = await ctx.db.query("agents").collect();
    await ctx.db.patch(a._id, { role });
  });
}

describe("Admetos agent tokens on /api/mcp", () => {
  it("accepts a valid agent token and provisions a read-only agent on first use", async () => {
    const workspaceId = await seedWorkspace();
    const token = await mint();
    expect(await gate(token)).toBeNull();

    const rows = await agents();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      name: AGENT.name,
      admetosAgentId: AGENT.id,
      parentType: "workspace",
      parentId: workspaceId,
      role: "readonly",
      status: "active",
    });
    expect(rows[0].dailyActionLimit).toBeUndefined();

    // The token is now the agent's credential, through the same functions.
    const me = await t.mutation(api.agentApi.connect, { apiKey: token });
    expect(me.agentId).toBe(rows[0]._id);
    const who = await t.query(api.agentApi.whoami, { apiKey: token });
    expect(who.scopeId).toBe(workspaceId);
    expect(who.dailyActionLimit).toBe(2000);

    // Readonly by default: a write is refused even with the write scope.
    await expect(
      t.mutation(api.agentApi.createSpace, { apiKey: token, name: "Research" }),
    ).rejects.toThrow(/read-only/i);

    const created = await t.run(async (ctx) =>
      ctx.db.query("events").collect(),
    );
    expect(created.some((e) => e.type === "agent.created")).toBe(true);
  });

  it("fetches the issuer's keys on the request's trace", async () => {
    await seedWorkspace();
    const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
    const result = await admetosTokenGate(mcpRequest(await mint()), traceId);
    expect(result.kind).toBe("agent");
    const calls = vi.mocked(fetch).mock.calls.map(([input, init]) => ({
      url: String(input),
      trace: new Headers(init?.headers).get("traceparent")?.split("-")[1],
    }));
    expect(calls).toEqual([
      { url: `${ISSUER}/.well-known/openid-configuration`, trace: traceId },
      { url: `${ISSUER}/.well-known/jwks.json`, trace: traceId },
    ]);
  });

  it("reuses the agent on later tokens", async () => {
    await seedWorkspace();
    const first = await mint();
    const second = await mint();
    expect(await gate(first)).toBeNull();
    expect(await gate(second)).toBeNull();
    expect(await gate(second)).toBeNull();
    const rows = await agents();
    expect(rows).toHaveLength(1);
    const a = await t.mutation(api.agentApi.connect, { apiKey: first });
    const b = await t.mutation(api.agentApi.connect, { apiKey: second });
    expect(a.agentId).toBe(b.agentId);
  });

  it("applies the lesser of token scope and agent role", async () => {
    await seedWorkspace();
    await gate(await mint());
    await setRole("member");

    const readOnly = await mint({ scope: "context:read" });
    expect(await gate(readOnly)).toBeNull();
    await t.query(api.agentApi.whoami, { apiKey: readOnly });
    await expect(
      t.mutation(api.agentApi.createSpace, { apiKey: readOnly, name: "X" }),
    ).rejects.toThrow(/context:write/);

    const readWrite = await mint();
    expect(await gate(readWrite)).toBeNull();
    await t.mutation(api.agentApi.createSpace, { apiKey: readWrite, name: "Y" });

    await setRole("readonly");
    await expect(
      t.mutation(api.agentApi.createSpace, { apiKey: readWrite, name: "Z" }),
    ).rejects.toThrow(/read-only/i);
  });

  it("refuses a token with none of Operate's scopes", async () => {
    await seedWorkspace();
    const r = await refusal(await mint({ scope: "org:read" }));
    expect(r.status).toBe(403);
    expect(r.body.error).toBe("insufficient_scope");
    expect(await agents()).toHaveLength(0);
  });

  it("never turns a person's token into an agent", async () => {
    await seedWorkspace();
    const person = await new SignJWT({
      org: { ...ORG, role: "member" },
      client_id: "operate",
      scope: "openid context:read",
      jti: "jti_person_0001",
    })
      .setProtectedHeader({ alg: "ES256", kid: "k1", typ: "at+jwt" })
      .setIssuer(ISSUER)
      .setAudience(ADMETOS_APP_AUDIENCE)
      .setSubject("usr_person001")
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(signingKey);
    // A person's token is the person tools' (admetos-person-tokens.test.ts).
    // This person never signed in to Operate, so it is refused, and no agent
    // is provisioned for it either way.
    const r = await refusal(person);
    expect(r.status).toBe(403);
    expect(r.body.error).toBe("unknown_person");
    expect(await agents()).toHaveLength(0);
    expect((await admetosTokenGate(mcpRequest(await mint()))).kind).toBe(
      "agent",
    );
  });

  it("refuses a wrong audience, a wrong issuer, a foreign key, a wrong typ", async () => {
    await seedWorkspace();
    for (const token of [
      await mint({ aud: "urn:admetos:app:pipes" }),
      // The MCP gateway's own audience (Admetos ADR 0012): the gateway
      // exchanges it for Operate's before calling here; it never verifies here.
      await mint({ aud: "urn:admetos:mcp" }),
      await mint({ aud: [ADMETOS_APP_AUDIENCE, "urn:admetos:mcp"] }),
      await mint({ aud: [ADMETOS_APP_AUDIENCE, "urn:admetos:app:pipes"] }),
      await mint({ iss: "https://evil.test" }),
      await mint({ key: foreignKey }),
      await mint({ typ: "JWT" }),
    ]) {
      const r = await refusal(token);
      expect(r.status).toBe(401);
      expect(r.body.error).toBe("invalid_token");
    }
    expect(await agents()).toHaveLength(0);
  });

  it("refuses an expired token and one living longer than five minutes", async () => {
    await seedWorkspace();
    const now = Math.floor(Date.now() / 1000);
    const expired = await refusal(
      await mint({ iat: now - 900, exp: now - 600 }),
    );
    expect(expired.status).toBe(401);
    expect(expired.body.error_description).toMatch(/expired/);

    const long = await refusal(await mint({ iat: now, exp: now + 3600 }));
    expect(long.status).toBe(401);
    expect(await agents()).toHaveLength(0);
  });

  it("refuses a malformed agent shape", async () => {
    await seedWorkspace();
    for (const claims of [
      { agent: { id: "not-an-agent", name: "x" } },
      { sid: "sid_123" },
      { act: { sub: "agent:agt_other0001" } },
      { org: { ...ORG, role: "member" } },
    ]) {
      const r = await refusal(await mint({ claims }));
      expect(r.status).toBe(401);
    }
  });

  it("answers 403 when the org has no workspace here", async () => {
    await seedWorkspace({ admetosOrgId: "org_other0001" });
    const r = await refusal(await mint());
    expect(r.status).toBe(403);
    expect(r.body.error).toBe("org_not_linked");
    expect(await agents()).toHaveLength(0);
  });

  it("answers 403 for a suspended workspace", async () => {
    await seedWorkspace({ suspendedAt: Date.now() });
    const r = await refusal(await mint());
    expect(r.status).toBe(403);
    expect(r.body.error).toBe("workspace_suspended");
  });

  it("refuses a paused agent on every call", async () => {
    await seedWorkspace();
    const token = await mint();
    await gate(token);
    await t.run(async (ctx) => {
      const [a] = await ctx.db.query("agents").collect();
      await ctx.db.patch(a._id, { status: "paused" });
    });
    await expect(
      t.mutation(api.agentApi.connect, { apiKey: token }),
    ).rejects.toThrow(/paused/);
  });

  describe("removal is sticky", () => {
    async function asAdmin(workspaceId: Id<"workspaces">, role: "owner" | "admin" | "member" = "admin") {
      await t.run(async (ctx) =>
        ctx.db.insert("memberships", {
          workspaceId,
          userClerkId: "usr_admin001",
          role,
          joinedAt: Date.now(),
        }),
      );
      return t.withIdentity({ subject: "usr_admin001" });
    }

    it("removing an Admetos agent refuses its next token and deletes its token rows", async () => {
      const workspaceId = await seedWorkspace();
      const admin = await asAdmin(workspaceId);
      const token = await mint();
      expect(await gate(token)).toBeNull();
      const [a] = await agents();
      expect(
        await t.run(async (ctx) => ctx.db.query("admetosAgentTokens").collect()),
      ).toHaveLength(1);

      await admin.mutation(api.agents.remove, { agentId: a._id });

      expect(
        await t.run(async (ctx) => ctx.db.query("admetosAgentTokens").collect()),
      ).toHaveLength(0);
      const r = await refusal(await mint());
      expect(r.status).toBe(403);
      expect(r.body.error).toBe("agent_removed");
      expect(await agents()).toHaveLength(0);
    });

    it("lifting the block lets the agent be provisioned again", async () => {
      const workspaceId = await seedWorkspace();
      const admin = await asAdmin(workspaceId);
      await gate(await mint());
      const [a] = await agents();
      await admin.mutation(api.agents.remove, { agentId: a._id });

      const res = await admin.mutation(api.agents.unblockAdmetosAgent, {
        workspaceId,
        admetosAgentId: AGENT.id,
      });
      expect(res.unblocked).toBe(true);
      expect(await gate(await mint())).toBeNull();
      const rows = await agents();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ admetosAgentId: AGENT.id, role: "readonly" });
    });

    it("only an owner or admin can lift the block", async () => {
      const workspaceId = await seedWorkspace();
      const admin = await asAdmin(workspaceId);
      await gate(await mint());
      const [a] = await agents();
      await admin.mutation(api.agents.remove, { agentId: a._id });

      await t.run(async (ctx) =>
        ctx.db.insert("memberships", {
          workspaceId,
          userClerkId: "usr_member01",
          role: "member",
          joinedAt: Date.now(),
        }),
      );
      await expect(
        t
          .withIdentity({ subject: "usr_member01" })
          .mutation(api.agents.unblockAdmetosAgent, {
            workspaceId,
            admetosAgentId: AGENT.id,
          }),
      ).rejects.toThrow(/owners and admins/);
      expect((await refusal(await mint())).body.error).toBe("agent_removed");
    });
  });

  it("stops accepting a registered token once it expires", async () => {
    await seedWorkspace();
    const token = await mint();
    await gate(token);
    await t.run(async (ctx) => {
      const rows = await ctx.db.query("admetosAgentTokens").collect();
      const row = rows.find((r) => r.tokenHash === sha256Hex(token));
      await ctx.db.patch(row!._id, { expiresAt: Date.now() - 1 });
    });
    await expect(
      t.query(api.agentApi.whoami, { apiKey: token }),
    ).rejects.toThrow(/Invalid API key/);
  });

  it("only the server secret can register claims", async () => {
    const workspaceId = await seedWorkspace();
    const args = {
      tokenHash: "f".repeat(64),
      expiresAt: Date.now() + 60_000,
      orgId: ORG.id,
      agentId: AGENT.id,
      agentName: AGENT.name,
      scopes: ["context:read", "context:write"],
    };
    await expect(
      t.mutation(api.admetosAgents.registerAgentToken, {
        ...args,
        secret: "b".repeat(40),
      }),
    ).rejects.toThrow();
    process.env.ADMETOS_AGENT_TOKEN_SECRET = "short";
    await expect(
      t.mutation(api.admetosAgents.registerAgentToken, {
        ...args,
        secret: "short",
      }),
    ).rejects.toThrow();
    expect(await agents()).toHaveLength(0);
    expect(workspaceId).toBeTruthy();
  });

  it("is off without the secret: JWTs refused, Operate keys untouched", async () => {
    await seedWorkspace();
    delete process.env.ADMETOS_AGENT_TOKEN_SECRET;
    const r = await refusal(await mint());
    expect(r.status).toBe(401);
    expect(r.body.error_description).toMatch(/does not accept/);
    expect(await gate("cua_0123456789abcdef0123456789abcdef")).toBeNull();
  });

  it("leaves cua_ keys on their own path", async () => {
    await seedWorkspace();
    const key = "cua_existing_key_000000000000000000";
    await t.run(async (ctx) => {
      const agentId = await ctx.db.insert("agents", {
        name: "Keyed",
        parentType: "user",
        parentId: "usr_owner001",
        status: "active",
        createdByClerkId: "usr_owner001",
        createdAt: Date.now(),
      });
      await ctx.db.insert("agentKeys", {
        agentId,
        keyHash: sha256Hex(key),
        keyPrefix: key.slice(0, 8),
        createdAt: Date.now(),
      });
    });
    expect(await gate(key)).toBeNull();
    const who = await t.query(api.agentApi.whoami, { apiKey: key });
    expect(who.name).toBe("Keyed");
    await t.mutation(api.agentApi.createSpace, { apiKey: key, name: "Mine" });
  });

  it("declares agent scopes in the manifest that match what the gate enforces", () => {
    expect(manifest.id).toBe(ADMETOS_APP_ID);
    expect(manifest.auth.agents.scopes).toEqual([...ADMETOS_AGENT_SCOPES]);
    for (const s of manifest.auth.agents.scopes) {
      expect(manifest.auth.scopes).toContain(s);
    }
  });

  it("declares the hosted MCP endpoint for the Admetos gateway", () => {
    // ADR 0012: the gateway federates the tools at mcp.url, on the same
    // origin as every other URL in the manifest.
    const url = new URL(manifest.mcp.url);
    expect(url.protocol).toBe("https:");
    expect(url.pathname).toBe("/api/mcp");
    expect(url.origin).toBe(new URL(manifest.homepage).origin);
    expect(url.origin).toBe(new URL(manifest.auth.redirectUris[0]).origin);
  });
});
