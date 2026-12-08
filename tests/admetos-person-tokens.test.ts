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
import { convexTest, type TestConvex } from "convex-test";
import schema from "../convex/schema";
import { api } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { sha256Hex } from "../convex/_agentAuth";
import { ADMETOS_APP_AUDIENCE } from "../convex/_admetos";

// Admetos PERSON access tokens on /api/mcp: a person's AI client through the
// org's MCP gateway. Offline end to end: a local ES256 key behind a stubbed
// issuer, the real gate, registration routed into convex-test, then the token
// used against the person functions, which run as that person through _authz.

const ISSUER = "https://accounts.test";
const SECRET = "p".repeat(40);
const ORG = { id: "org_acme0001", slug: "acme", name: "Acme" };
const ADA = "usr_ada000001";
const BEN = "usr_ben000001";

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
let t: TestConvex<typeof schema>;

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
const { PERSON_TOOLS } = await import("../src/lib/admetos/person-mcp");

let signingKey: CryptoKey;
let jwks: { keys: unknown[] };

beforeAll(async () => {
  const pair = await generateKeyPair("ES256");
  signingKey = pair.privateKey;
  const jwk = await exportJWK(pair.publicKey);
  jwks = { keys: [{ ...jwk, kid: "k1", alg: "ES256", use: "sig" }] };
});

beforeEach(() => {
  t = convexTest(schema, modules);
  resetAdmetosCaches();
  resetAgentTokenCache();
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

let jti = 0;
async function personToken(
  opts: {
    sub?: string;
    role?: string;
    scope?: string;
    claims?: Record<string, unknown>;
    aud?: string;
    lifetime?: number;
  } = {},
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return await new SignJWT({
    org: { ...ORG, role: opts.role ?? "member" },
    client_id: "mcp-client-claude",
    app: "operate",
    scope: opts.scope ?? "context:read context:write events:read",
    jti: `jti_person_${++jti}`,
    ...opts.claims,
  })
    .setProtectedHeader({ alg: "ES256", kid: "k1", typ: "at+jwt" })
    .setIssuer(ISSUER)
    .setAudience(opts.aud ?? ADMETOS_APP_AUDIENCE)
    .setSubject(opts.sub ?? ADA)
    .setIssuedAt(now)
    .setExpirationTime(now + (opts.lifetime ?? 300))
    .sign(signingKey);
}

function mcpRequest(bearer: string): Request {
  return new Request("https://operate.test/api/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${bearer}` },
  });
}

async function gate(bearer: string) {
  return await admetosTokenGate(mcpRequest(bearer));
}

type Seed = {
  workspaceId: Id<"workspaces">;
  openListId: Id<"lists">;
  privateListId: Id<"lists">;
  personalListId: Id<"lists">;
  taskId: Id<"tasks">;
};

// Acme mirrors the org. Ada is a member; Ben owns it. A private space Ada is
// not in, and Ada's own personal space, sit beside the shared one.
async function seed(): Promise<Seed> {
  return await t.run(async (ctx) => {
    const now = Date.now();
    for (const [clerkId, name] of [
      [ADA, "Ada"],
      [BEN, "Ben"],
    ]) {
      await ctx.db.insert("users", {
        clerkId,
        email: `${name.toLowerCase()}@example.com`,
        name,
      });
    }
    const workspaceId = await ctx.db.insert("workspaces", {
      name: ORG.name,
      slug: ORG.slug,
      ownerClerkId: BEN,
      admetosOrgId: ORG.id,
      createdAt: now,
    });
    await ctx.db.insert("memberships", {
      workspaceId,
      userClerkId: BEN,
      role: "owner",
      joinedAt: now,
    });
    await ctx.db.insert("memberships", {
      workspaceId,
      userClerkId: ADA,
      role: "member",
      joinedAt: now,
    });
    const list = async (
      parentType: "user" | "workspace",
      parentId: string,
      name: string,
      extra: Record<string, unknown> = {},
    ) => {
      const spaceId = await ctx.db.insert("spaces", {
        name,
        parentType,
        parentId,
        position: 0,
        createdAt: now,
        ...extra,
      });
      const listId = await ctx.db.insert("lists", {
        name: `${name} list`,
        parentType: "space",
        parentId: spaceId,
        position: 0,
        createdAt: now,
      });
      const statusId = await ctx.db.insert("listStatuses", {
        listId,
        name: "To Do",
        color: "#888888",
        category: "open",
        position: 0,
        createdAt: now,
      });
      await ctx.db.insert("listStatuses", {
        listId,
        name: "Done",
        color: "#888888",
        category: "complete",
        position: 1,
        createdAt: now,
      });
      return { listId, statusId };
    };
    const open = await list("workspace", workspaceId, "Shared");
    const priv = await list("workspace", workspaceId, "Board", {
      private: true,
      createdByClerkId: BEN,
      memberClerkIds: [BEN],
    });
    const personal = await list("user", ADA, "Mine");
    const taskId = await ctx.db.insert("tasks", {
      listId: open.listId,
      title: "Draft the brief",
      statusId: open.statusId,
      assigneeClerkIds: [],
      createdByClerkId: BEN,
      position: 0,
      createdAt: now,
    });
    return {
      workspaceId,
      openListId: open.listId,
      privateListId: priv.listId,
      personalListId: personal.listId,
      taskId,
    };
  });
}

describe("Admetos person tokens on /api/mcp", () => {
  it("acts as the person, with the person's own access", async () => {
    const s = await seed();
    const token = await personToken();
    expect((await gate(token)).kind).toBe("person");

    const me = await t.query(api.admetosPeople.whoami, { token });
    expect(me).toMatchObject({
      kind: "person",
      userId: ADA,
      name: "Ada",
      role: "member",
      canWrite: true,
      workspace: { id: s.workspaceId, name: "Acme" },
    });

    // The private space Ada is not in does not exist for her assistant.
    const tree = await t.query(api.admetosPeople.tree, { token });
    expect(tree.map((sp) => sp.name)).toEqual(["Shared"]);
    await expect(
      t.query(api.admetosPeople.listTasks, { token, listId: s.privateListId }),
    ).rejects.toThrow(/forbidden/i);

    const tasks = await t.query(api.admetosPeople.listTasks, {
      token,
      listId: s.openListId,
    });
    expect(tasks.map((x) => x.title)).toEqual(["Draft the brief"]);

    const created = await t.mutation(api.admetosPeople.createTask, {
      token,
      listId: s.openListId,
      title: "Book the venue",
      priority: "high",
    });
    const detail = await t.query(api.admetosPeople.getTask, {
      token,
      taskId: created,
    });
    expect(detail).toMatchObject({ title: "Book the venue", priority: "high" });
    const done = detail.statuses.find((x) => x.category === "complete")!;
    await t.mutation(api.admetosPeople.updateTask, {
      token,
      taskId: created,
      statusId: done.id,
    });
    await t.mutation(api.admetosPeople.commentOnTask, {
      token,
      taskId: created,
      body: "Booked for Thursday.",
    });

    // Recorded as Ada, a person, never as an agent.
    const events = await t.run((ctx) => ctx.db.query("events").collect());
    const mine = events.filter((e) => e.entityId === created);
    expect(mine.length).toBeGreaterThan(0);
    for (const e of mine) {
      expect(e.actorType).toBe("user");
      expect(e.actorId).toBe(ADA);
    }
    const agents = await t.run((ctx) => ctx.db.query("agents").collect());
    expect(agents).toHaveLength(0);
    const comments = await t.run((ctx) => ctx.db.query("messages").collect());
    expect(comments[0]).toMatchObject({
      parentType: "task",
      parentId: created,
      authorClerkId: ADA,
    });
  });

  it("stays inside the token's workspace, even where the person may go", async () => {
    const s = await seed();
    const token = await personToken();
    await gate(token);
    // Ada's personal space is hers, but this connection speaks for Acme.
    await expect(
      t.query(api.admetosPeople.listTasks, { token, listId: s.personalListId }),
    ).rejects.toThrow(/workspace/i);
    await expect(
      t.mutation(api.admetosPeople.createTask, {
        token,
        listId: s.personalListId,
        title: "Nope",
      }),
    ).rejects.toThrow(/workspace/i);
  });

  it("reads without context:write and refuses every write", async () => {
    const s = await seed();
    const token = await personToken({ scope: "context:read" });
    expect((await gate(token)).kind).toBe("person");
    expect(
      (await t.query(api.admetosPeople.whoami, { token })).canWrite,
    ).toBe(false);
    await t.query(api.admetosPeople.listTasks, { token, listId: s.openListId });
    await expect(
      t.mutation(api.admetosPeople.createTask, {
        token,
        listId: s.openListId,
        title: "Nope",
      }),
    ).rejects.toThrow(/read-only/i);
    await expect(
      t.mutation(api.admetosPeople.commentOnTask, {
        token,
        taskId: s.taskId,
        body: "Nope",
      }),
    ).rejects.toThrow(/read-only/i);
  });

  it("refuses a token with none of Operate's scopes", async () => {
    await seed();
    const r = await gate(await personToken({ scope: "openid events:read" }));
    expect(r.kind).toBe("refused");
    if (r.kind === "refused") expect(r.response.status).toBe(403);
  });

  it("refuses a person Operate has never seen, and a non-member", async () => {
    await seed();
    const stranger = await gate(await personToken({ sub: "usr_stranger1" }));
    expect(stranger.kind).toBe("refused");
    if (stranger.kind === "refused") {
      expect(stranger.response.status).toBe(403);
      expect((await stranger.response.json()).error).toBe("unknown_person");
    }
    await t.run(async (ctx) => {
      await ctx.db.insert("users", {
        clerkId: "usr_outsider1",
        email: "out@example.com",
      });
    });
    const outsider = await gate(await personToken({ sub: "usr_outsider1" }));
    expect(outsider.kind).toBe("refused");
    if (outsider.kind === "refused") {
      expect((await outsider.response.json()).error).toBe("not_a_member");
    }
  });

  it("refuses a token minted before a membership change Operate already applied", async () => {
    await seed();
    // Accounts removed Ada and invited her back; Operate applied version 5.
    await t.run(async (ctx) => {
      await ctx.db.insert("admetosMembershipMarks", {
        admetosOrgId: ORG.id,
        userClerkId: ADA,
        version: 5,
        updatedAt: Date.now(),
      });
    });
    const versioned = (membershipVersion?: number) =>
      personToken({
        claims: {
          org: {
            ...ORG,
            role: "member",
            ...(membershipVersion === undefined ? {} : { membershipVersion }),
          },
        },
      });
    for (const old of [await versioned(4), await versioned()]) {
      const r = await gate(old);
      expect(r.kind).toBe("refused");
      if (r.kind === "refused") {
        expect(r.response.status).toBe(403);
        expect((await r.response.json()).error).toBe("stale_membership");
      }
    }
    // The same version and a newer one are the membership Operate holds.
    expect((await gate(await versioned(5))).kind).not.toBe("refused");
    expect((await gate(await versioned(6))).kind).not.toBe("refused");
    // A token never moves the mark.
    const marks = await t.run(async (ctx) =>
      (await ctx.db.query("admetosMembershipMarks").collect()).map((m) => m.version),
    );
    expect(marks).toEqual([5]);
  });

  it("does not widen a member to the role the token claims", async () => {
    await seed();
    const token = await personToken({ role: "owner" });
    await gate(token);
    expect((await t.query(api.admetosPeople.whoami, { token })).role).toBe(
      "member",
    );
  });

  it("stops the moment the person leaves the workspace", async () => {
    const s = await seed();
    const token = await personToken();
    await gate(token);
    await t.query(api.admetosPeople.listTasks, { token, listId: s.openListId });
    await t.run(async (ctx) => {
      const m = await ctx.db
        .query("memberships")
        .withIndex("by_user_and_workspace", (q) =>
          q.eq("userClerkId", ADA).eq("workspaceId", s.workspaceId),
        )
        .unique();
      await ctx.db.delete(m!._id);
    });
    await expect(
      t.query(api.admetosPeople.listTasks, { token, listId: s.openListId }),
    ).rejects.toThrow(/invalid api key/i);
  });

  it("stops at expiry and for a suspended person", async () => {
    const s = await seed();
    const token = await personToken();
    await gate(token);
    await t.run(async (ctx) => {
      const user = await ctx.db
        .query("users")
        .withIndex("by_clerk_id", (q) => q.eq("clerkId", ADA))
        .first();
      await ctx.db.patch(user!._id, { suspendedAt: Date.now() });
    });
    await expect(
      t.query(api.admetosPeople.whoami, { token }),
    ).rejects.toThrow(/suspended/i);
    await t.run(async (ctx) => {
      const row = await ctx.db
        .query("admetosPersonTokens")
        .withIndex("by_token_hash", (q) => q.eq("tokenHash", sha256Hex(token)))
        .unique();
      await ctx.db.patch(row!._id, { expiresAt: Date.now() - 1 });
    });
    await expect(
      t.query(api.admetosPeople.listTasks, { token, listId: s.openListId }),
    ).rejects.toThrow(/invalid api key/i);
  });

  it("refuses delegated, agent-shaped and long-lived person tokens", async () => {
    await seed();
    for (const token of [
      await personToken({ claims: { act: { sub: "agent:agt_research01" } } }),
      await personToken({ sub: "agent:agt_research01" }),
      await personToken({ claims: { agent: { id: "agt_x", name: "x" } } }),
      await personToken({ lifetime: 3600 }),
      await personToken({ aud: "urn:admetos:mcp" }),
    ]) {
      const r = await gate(token);
      expect(r.kind).toBe("refused");
      if (r.kind === "refused") expect(r.response.status).toBe(401);
    }
    const rows = await t.run((ctx) =>
      ctx.db.query("admetosPersonTokens").collect(),
    );
    expect(rows).toHaveLength(0);
  });

  it("is not an Operate key: the agent functions refuse a person token", async () => {
    await seed();
    const token = await personToken();
    await gate(token);
    await expect(
      t.query(api.agentApi.whoami, { apiKey: token }),
    ).rejects.toThrow(/invalid api key/i);
  });

  it("only the server secret can register a person", async () => {
    const s = await seed();
    await expect(
      t.mutation(api.admetosPeople.registerPersonToken, {
        secret: "x".repeat(40),
        tokenHash: sha256Hex("forged"),
        expiresAt: Date.now() + 60_000,
        orgId: ORG.id,
        subject: ADA,
        scopes: ["context:write"],
      }),
    ).rejects.toThrow();
    expect(s.workspaceId).toBeTruthy();
  });

  it("names the scope each person tool needs for the gateway", () => {
    const names = PERSON_TOOLS.map((tool) => tool.name);
    expect(new Set(names).size).toBe(names.length);
    for (const tool of PERSON_TOOLS) {
      expect(tool.name).toMatch(/^[a-z_]+$/);
    }
    expect(
      PERSON_TOOLS.filter((tool) => tool.write).map((tool) => tool.name),
    ).toEqual(["create_task", "update_task", "comment_on_task"]);
  });
});
