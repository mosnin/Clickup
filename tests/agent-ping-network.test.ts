import { afterEach, describe, expect, it, vi } from "vitest";
import { convexTest } from "convex-test";
import schema from "../convex/schema";
import { internal } from "../convex/_generated/api";

// A notify URL is set by whoever manages the agent, so its wake pings get the
// same network rules as webhooks at the moment of delivery: the name is
// resolved and every address must be public, and a redirect is never
// followed (a public endpoint could bounce the signed ping inward).

const PUBLIC_HOST = "runtime.example.test";
vi.mock("node:dns/promises", () => ({
  lookup: async (hostname: string) =>
    hostname === PUBLIC_HOST
      ? [{ address: "93.184.216.34", family: 4 }]
      : [{ address: "10.0.0.7", family: 4 }],
}));

const modules = import.meta.glob("../convex/**/*.*s");

async function setup(notifyUrl: string) {
  const t = convexTest(schema, modules);
  const deliveryId = await t.run(async (ctx) => {
    const agentId = await ctx.db.insert("agents", {
      name: "Runner",
      parentType: "user",
      parentId: "user_owner",
      status: "active",
      role: "member",
      notifyUrl,
      createdByClerkId: "user_owner",
      createdAt: Date.now(),
    });
    return await ctx.db.insert("agentPingDeliveries", {
      scopeType: "user",
      scopeId: "user_owner",
      agentId,
      type: "task.assigned",
      payload: {},
      status: "pending",
      attempts: 0,
      createdAt: Date.now(),
    });
  });
  return { t, deliveryId };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("agent wake pings", () => {
  it.each([
    "https://127.0.0.1/wake",
    "https://169.254.169.254/latest/meta-data",
    "https://internal.example.test/wake",
    "http://93.184.216.34/wake",
  ])("never reach %s", async (url) => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);
    const { t, deliveryId } = await setup(url);
    await t.action(internal.agentPingDeliveryAction.deliver, { deliveryId });
    expect(fetchMock).not.toHaveBeenCalled();
    const row = await t.run((ctx) => ctx.db.get(deliveryId));
    expect(row?.status).not.toBe("delivered");
    expect(row?.lastError).toMatch(/unsafe|resolved/i);
  });

  it("go to a public address and refuse redirects", async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);
    const { t, deliveryId } = await setup(`https://${PUBLIC_HOST}/wake`);
    await t.action(internal.agentPingDeliveryAction.deliver, { deliveryId });
    expect(fetchMock).toHaveBeenCalledOnce();
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(init.redirect).toBe("error");
    const row = await t.run((ctx) => ctx.db.get(deliveryId));
    expect(row?.status).toBe("delivered");
  });
});
