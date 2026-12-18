import { describe, expect, it } from "vitest";
import { convexTest } from "convex-test";
import schema from "../convex/schema";
import { api } from "../convex/_generated/api";
import { sha256Hex } from "../convex/_agentAuth";

// An account hold is a kill switch. People are stopped at requireIdentity,
// but agents authenticate with their own credentials and never pass through
// it, so the hold has to reach requireAgentByKey too: a suspended person's
// own agents, and every agent of a suspended workspace, stop answering.

const modules = import.meta.glob("../convex/**/*.*s");

const OWNER = { subject: "user_owner", email: "owner@acme.test" };
const WORKSPACE_KEY = "cua_workspace_agent_key_000000000000000000000000";
const PERSONAL_KEY = "cua_personal_agent_key_0000000000000000000000000";

async function setup() {
  const t = convexTest(schema, modules);
  const ids = await t.run(async (ctx) => {
    const userId = await ctx.db.insert("users", {
      clerkId: OWNER.subject,
      email: OWNER.email,
    });
    const workspaceId = await ctx.db.insert("workspaces", {
      name: "Acme",
      slug: "acme",
      ownerClerkId: OWNER.subject,
      createdAt: Date.now(),
    });
    await ctx.db.insert("memberships", {
      workspaceId,
      userClerkId: OWNER.subject,
      role: "owner",
      joinedAt: Date.now(),
    });
    for (const [parentType, parentId, key] of [
      ["workspace", workspaceId, WORKSPACE_KEY],
      ["user", OWNER.subject, PERSONAL_KEY],
    ] as const) {
      const agentId = await ctx.db.insert("agents", {
        name: `${parentType} agent`,
        parentType,
        parentId,
        status: "active",
        role: "member",
        createdByClerkId: OWNER.subject,
        createdAt: Date.now(),
      });
      await ctx.db.insert("agentKeys", {
        agentId,
        keyHash: sha256Hex(key),
        keyPrefix: key.slice(0, 12),
        createdAt: Date.now(),
      });
    }
    return { userId, workspaceId };
  });
  return { t, ...ids };
}

describe("account holds reach agents", () => {
  it("a suspended workspace's agents are refused", async () => {
    const { t, workspaceId } = await setup();
    await expect(
      t.query(api.agentApi.whoami, { apiKey: WORKSPACE_KEY }),
    ).resolves.toBeTruthy();

    await t.run((ctx) =>
      ctx.db.patch(workspaceId, { suspendedAt: Date.now(), suspendedReason: "test" }),
    );
    await expect(
      t.query(api.agentApi.whoami, { apiKey: WORKSPACE_KEY }),
    ).rejects.toThrow(/suspended/i);
    // The person's own agent is not the workspace's, and keeps working.
    await expect(
      t.query(api.agentApi.whoami, { apiKey: PERSONAL_KEY }),
    ).resolves.toBeTruthy();
  });

  it("a suspended person's own agents are refused", async () => {
    const { t, userId } = await setup();
    await expect(
      t.query(api.agentApi.whoami, { apiKey: PERSONAL_KEY }),
    ).resolves.toBeTruthy();

    await t.run((ctx) =>
      ctx.db.patch(userId, { suspendedAt: Date.now(), suspendedReason: "test" }),
    );
    await expect(
      t.query(api.agentApi.whoami, { apiKey: PERSONAL_KEY }),
    ).rejects.toThrow(/suspended/i);

    // Lifting the hold lets it back in.
    await t.run((ctx) =>
      ctx.db.patch(userId, { suspendedAt: undefined, suspendedReason: undefined }),
    );
    await expect(
      t.query(api.agentApi.whoami, { apiKey: PERSONAL_KEY }),
    ).resolves.toBeTruthy();
  });
});
