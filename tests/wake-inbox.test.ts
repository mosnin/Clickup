import { describe, expect, it } from "vitest";
import { convexTest } from "convex-test";
import schema from "../convex/schema";
import { api } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { sha256Hex } from "../convex/_agentAuth";

const modules = import.meta.glob("../convex/**/*.*s");
const apiKey = "cua_wake_worker";
const otherKey = "cua_wake_neighbor";

async function inbox() {
  const t = convexTest(schema, modules);
  const { agentId, otherId, workspaceId } = await t.run(async (ctx) => {
    const workspaceId = await ctx.db.insert("workspaces", {
      name: "Inbox",
      slug: "inbox",
      ownerClerkId: "owner",
      createdAt: Date.now(),
    });
    const worker = async (key: string) => {
      const id = await ctx.db.insert("agents", {
        name: "Reader",
        parentType: "workspace",
        parentId: workspaceId,
        status: "active",
        createdByClerkId: "owner",
        createdAt: Date.now(),
      });
      await ctx.db.insert("agentKeys", {
        agentId: id,
        keyHash: sha256Hex(key),
        keyPrefix: key.slice(0, 8),
        createdAt: Date.now(),
      });
      return id;
    };
    return {
      workspaceId,
      agentId: await worker(apiKey),
      otherId: await worker(otherKey),
    };
  });
  // Keep every source timestamp identical, even across later insertions.
  const time = Date.now();
  const deliver = (count: number, target = agentId, createdAt = time) =>
    t.run(async (ctx) => {
      const ids: Id<"agentPingDeliveries">[] = [];
      for (let i = 0; i < count; i++) {
        ids.push(
          await ctx.db.insert("agentPingDeliveries", {
            workspaceId,
            agentId: target,
            type: "task.assigned",
            status: "poll_required",
            attempts: 0,
            payload: { i },
            createdAt,
          }),
        );
      }
      return ids;
    });
  const page = (pageSize: number, cursor?: string, key = apiKey) =>
    t.query(api.agentApi.listWakeInboxPage, { apiKey: key, pageSize, cursor });
  const ack = (deliveryId: Id<"agentPingDeliveries">, key = apiKey) =>
    t.mutation(api.agentApi.acknowledgeWakeDelivery, {
      apiKey: key,
      deliveryId,
    });
  return { t, agentId, otherId, deliver, page, ack };
}

describe("wake inbox recovery", () => {
  it.each([51, 201])(
    "drains %d pending deliveries despite arrivals and a restart",
    async (count) => {
      const { page, deliver, ack } = await inbox();
      const original = await deliver(count);
      const seen: string[] = [];
      const later: string[] = [];
      let cursor: string | undefined;
      for (let i = 0; i < Math.ceil(count / 50); i++) {
        const result = await page(50, cursor);
        const ids = result.deliveries.map((d) => d.deliveryId);
        expect(ids).toEqual(original.slice(i * 50, i * 50 + 50));
        seen.push(...ids);
        // Only the cursor survives a reconnect. The page boundary itself
        // leaves the pending index before we use it to resume.
        for (const id of ids) await ack(id);
        later.push(...(await deliver(1)));
        later.push(...(await deliver(1, undefined, 1)));
        const saved = JSON.parse(JSON.stringify(result.nextCursor));
        if (seen.length < count) expect(saved).toEqual(expect.any(String));
        else expect(saved).toBeNull();
        cursor = saved ?? undefined;
      }
      expect(seen).toEqual(original);
      const next = await page(50);
      expect(next.deliveries.map((d) => d.deliveryId)).toEqual(later);
      expect(next.nextCursor).toBeNull();
    },
  );

  it("preserves the latest 50 as an array for existing clients", async () => {
    const { t, deliver, page } = await inbox();
    const ids = await deliver(51);
    const legacy = await t.query(api.agentApi.listWakeInbox, { apiKey });
    expect(legacy.map((d) => d.deliveryId)).toEqual(ids.slice(1).reverse());
    const oldest = await page(2);
    expect(oldest.deliveries[1]).toEqual(legacy[49]);
    expect(oldest.deliveries[0].deliveryId).toBe(ids[0]);
  });

  it("resumes a saved cursor after acknowledgments at both boundaries", async () => {
    const { page, deliver, ack } = await inbox();
    const ids = await deliver(7);
    const { nextCursor } = await page(2);
    expect(nextCursor).toBeTruthy();
    await ack(ids[1]);
    await ack(ids[3]);
    await ack(ids[6]);
    await deliver(3);
    const resumed = await page(5, nextCursor!);
    expect(resumed.deliveries.map((d) => d.deliveryId)).toEqual([
      ids[2],
      ids[4],
      ids[5],
    ]);
    expect(resumed.nextCursor).toBeNull();
    expect(await page(5, nextCursor!)).toEqual(resumed);
    // An interrupted caller can always start over and find its unacknowledged first item.
    expect((await page(1)).deliveries[0].deliveryId).toBe(ids[0]);
  });

  it("finishes an empty sweep even if a later delivery is waiting", async () => {
    const { page, deliver, ack } = await inbox();
    expect(await page(3)).toEqual({ deliveries: [], nextCursor: null });
    const [first, second] = await deliver(2);
    const { nextCursor } = await page(1);
    await ack(first);
    await ack(second);
    const [newId] = await deliver(1);
    expect(await page(1, nextCursor!)).toEqual({
      deliveries: [],
      nextCursor: null,
    });
    expect((await page(1)).deliveries[0].deliveryId).toBe(newId);
  });

  it("isolates readers and rejects a cursor from another worker", async () => {
    const { page, deliver, ack, otherId } = await inbox();
    const [own] = await deliver(2);
    const [theirs] = await deliver(1, otherId);
    const result = await page(1);
    expect(result.deliveries.map((d) => d.deliveryId)).toEqual([own]);
    await expect(page(1, result.nextCursor!, otherKey)).rejects.toThrow(
      /cursor/i,
    );
    await expect(ack(theirs)).rejects.toThrow(/not found/i);
    expect(
      (await page(1, undefined, otherKey)).deliveries.map((d) => d.deliveryId),
    ).toEqual([theirs]);
  });

  it("rechecks paused status on resumption", async () => {
    const { t, agentId, page, deliver } = await inbox();
    await deliver(2);
    const first = await page(1);
    await t.run((ctx) => ctx.db.patch(agentId, { status: "paused" }));
    await expect(page(1, first.nextCursor!)).rejects.toThrow(/paused/i);
  });

  it("refuses invalid bounds and malformed cursors instead of silently restarting", async () => {
    const { page, deliver } = await inbox();
    await deliver(2);
    const { nextCursor } = await page(1);
    await expect(page(1, nextCursor!.slice(0, -1))).rejects.toThrow(/cursor/i);
    for (const n of [0, 1.25, -1, 51])
      await expect(page(n)).rejects.toThrow(/pageSize/);
    for (const c of ["", "bad", "x".repeat(5000)])
      await expect(page(1, c)).rejects.toThrow(/cursor/i);
  });

  it("never moves presence backwards on the first or a repeated acknowledgment", async () => {
    const { t, agentId, deliver, ack } = await inbox();
    const [id] = await deliver(1);
    const future = Date.now() + 60_000;
    await t.run((ctx) => ctx.db.patch(agentId, { lastSeenAt: future }));
    const first = await ack(id);
    expect(await t.run((ctx) => ctx.db.get(agentId))).toMatchObject({
      lastSeenAt: future,
      lastConnectedAt: first.acknowledgedAt,
    });
    const newer = { lastSeenAt: future + 1, lastConnectedAt: future + 2 };
    await t.run((ctx) => ctx.db.patch(agentId, newer));
    const again = await ack(id);
    expect(again.acknowledgedAt).toBe(first.acknowledgedAt);
    expect(await t.run((ctx) => ctx.db.get(agentId))).toMatchObject(newer);
  });

  it("tells concurrent consumers which one recorded the receipt", async () => {
    const { deliver, ack, page } = await inbox();
    const [id] = await deliver(1);
    const both = await Promise.all([ack(id), ack(id)]);
    expect(both.map((r) => r.firstAcknowledgment).sort()).toEqual([
      false,
      true,
    ]);
    expect(both[0].acknowledgedAt).toBe(both[1].acknowledgedAt);
    expect(await page(1)).toEqual({ deliveries: [], nextCursor: null });
  });
});