import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { convexTest } from "convex-test";
import schema from "../convex/schema";
import { api, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { sha256Hex } from "../convex/_agentAuth";
import * as outbox from "../convex/_admetosOutbox";
import {
  DEFAULT_DELIVERY_POLICY,
  DELIVERY_RULES,
  checkDelivery,
  claimDelivery,
  newDelivery,
  publishVerdict,
  redriveDelivery,
  retryDelayMs,
  settleDelivery,
  type DeliveryState,
  type FakePlatform,
  type PublisherUnderTest,
} from "./support/admetos-conformance/index.js";

// Admetos ADR 0060: Operate's own way to the bus, checked by the conformance
// kit's delivery rules (tests/support/admetos-conformance). The publisher is
// the production path on convex-test: an agent creates a task through
// agentApi.createTask, whose mutation writes the event and its outbox row
// together; the first attempt is the `publish` action that mutation
// schedules; the drain is `admetosBus.drain`, as the cron runs it; dead
// letters are `admetosBus.deadLetters` and `admetosBus.redrive`, as an
// operator runs them. Every call goes through the real publishToBus and
// admetosFetch. Only the clock and `fetch` are stood in for.

const modules = import.meta.glob("../convex/**/*.*s");

const ISSUER = "https://accounts.conformance.invalid";
const EVENTS_URL = "https://events.conformance.invalid";
const ORG = "org_delivery01";
const KEY = "cua_delivery_key_scout";
const START = Date.UTC(2026, 11, 8, 12);
const ENV = {
  ADMETOS_EVENTS_URL: EVENTS_URL,
  ADMETOS_ISSUER: ISSUER,
  ADMETOS_CLIENT_ID: "operate",
  ADMETOS_CLIENT_SECRET: "conformance-secret",
};
const saved = Object.fromEntries(Object.keys(ENV).map((k) => [k, process.env[k]]));

beforeEach(() => {
  // Scheduled functions run only when the test runs them, as in the other
  // bus suites, and the clock is the scenario's.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  vi.setSystemTime(START);
  Object.assign(process.env, ENV);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  for (const [k, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[k];
    else process.env[k] = value;
  }
});

/** A workspace mirroring ORG, a list, and an agent holding an Operate key. */
async function seeded() {
  const t = convexTest(schema, modules);
  const listId = await t.run(async (ctx) => {
    const workspaceId = await ctx.db.insert("workspaces", {
      name: "Acme",
      slug: "acme",
      ownerClerkId: "usr_owner001",
      createdAt: START,
      admetosOrgId: ORG,
    });
    const spaceId = await ctx.db.insert("spaces", {
      name: "HQ",
      parentType: "workspace",
      parentId: workspaceId,
      position: 0,
      createdAt: START,
    });
    const listId = await ctx.db.insert("lists", {
      name: "Inbox",
      parentType: "space",
      parentId: spaceId,
      position: 0,
      createdAt: START,
    });
    await ctx.db.insert("listStatuses", {
      listId,
      name: "To Do",
      color: "#aaa",
      category: "open",
      position: 0,
      createdAt: START,
    });
    const agentId = await ctx.db.insert("agents", {
      name: "Scout",
      parentType: "workspace",
      parentId: workspaceId,
      status: "active",
      role: "member",
      createdByClerkId: "usr_owner001",
      createdAt: START,
    });
    await ctx.db.insert("agentKeys", {
      agentId,
      keyHash: sha256Hex(KEY),
      keyPrefix: KEY.slice(0, 12),
      createdAt: START,
    });
    return listId;
  });
  return { t, listId };
}

type PublishArgs = { outboxId: Id<"admetosOutbox">; agent?: { id: string; token: string; expiresAt: number } };

function operatePublisher(): PublisherUnderTest {
  let state: Awaited<ReturnType<typeof seeded>> | null = null;
  const ready = async () => (state ??= await seeded());
  let clock = START;
  const ran = new Set<string>();
  const at = (now: number, platform?: FakePlatform) => {
    clock = now;
    vi.setSystemTime(now);
    if (platform) vi.stubGlobal("fetch", platform.fetch);
  };

  return {
    async change(platform) {
      const { t, listId } = await ready();
      at(clock, platform);
      await t.mutation(api.agentApi.createTask, { apiKey: KEY, listId, title: `Task at ${clock}` });
      // What the scheduler runs as the mutation commits: the first attempt.
      const jobs = await t.run(async (ctx) =>
        (await ctx.db.system.query("_scheduled_functions").collect()).filter(
          (f) => f.name.startsWith("admetosBus") && f.name.includes("publish") && !ran.has(f._id),
        ),
      );
      expect(jobs).toHaveLength(1);
      for (const job of jobs) {
        ran.add(job._id);
        await t.action(internal.admetosBus.publish, job.args[0] as PublishArgs);
      }
    },
    async recover(platform, now) {
      const { t } = await ready();
      at(now, platform);
      await t.action(internal.admetosBus.drain, {});
    },
    async deadLetters() {
      const { t } = await ready();
      return t.query(internal.admetosBus.deadLetters, {});
    },
    async redrive(eventId, now) {
      const { t } = await ready();
      at(now);
      await t.mutation(internal.admetosBus.redrive, { eventId });
    },
  };
}

describe("Operate's outbox (Admetos ADR 0060)", () => {
  it("passes every delivery rule of the conformance kit", async () => {
    const results = await checkDelivery({
      app: "operate",
      issuer: ISSUER,
      eventsUrl: EVENTS_URL,
      fresh: operatePublisher,
      now: START,
    });
    expect(results.map((r) => r.id)).toEqual([...DELIVERY_RULES]);
    expect(results.filter((r) => !r.ok)).toEqual([]);
  });

  it("publishes an event whose first attempt never ran, once its lease lapses", async () => {
    const { t, listId } = await seeded();
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        calls.push(url);
        if (url.endsWith("/oauth2/token")) return Response.json({ access_token: "machine", expires_in: 300 });
        return Response.json({ accepted: [] }, { status: 202 });
      }),
    );
    // The mutation commits and the process dies before its scheduled attempt runs.
    await t.mutation(api.agentApi.createTask, { apiKey: KEY, listId, title: "Survives" });
    const [row] = await t.run((ctx) => ctx.db.query("admetosOutbox").collect());
    expect(row).toMatchObject({ status: "pending", attempts: 0, claimId: outbox.FIRST_ATTEMPT_CLAIM });

    // While the first attempt's lease holds, the drain leaves the row alone.
    vi.setSystemTime(START + outbox.DELIVERY_POLICY.leaseMs - 1);
    await t.action(internal.admetosBus.drain, {});
    expect(calls).toEqual([]);

    vi.setSystemTime(START + outbox.DELIVERY_POLICY.leaseMs);
    await t.action(internal.admetosBus.drain, {});
    // (The machine token may still be cached from an earlier case.)
    expect(calls.filter((u) => u === `${EVENTS_URL}/v1/events`)).toHaveLength(1);
    const made = calls.length;
    expect(await t.run((ctx) => ctx.db.get(row!._id))).toMatchObject({ status: "sent", attempts: 1 });

    // A first attempt that wakes up late finds the row is no longer its own.
    const [job] = await t.run(async (ctx) =>
      (await ctx.db.system.query("_scheduled_functions").collect()).filter((f) => f.name.startsWith("admetosBus") && f.name.includes("publish")),
    );
    await t.action(internal.admetosBus.publish, job!.args[0] as PublishArgs);
    expect(calls).toHaveLength(made);
  });

  it("queues a publish scheduled before the outbox, once", async () => {
    const { t } = await seeded();
    const eventId = await t.run(async (ctx) => {
      const workspace = await ctx.db.query("workspaces").first();
      return ctx.db.insert("events", {
        scopeType: "workspace",
        scopeId: workspace!._id,
        type: "task.created",
        actorType: "user",
        actorId: "usr_owner001",
        actorName: "Owner",
        entityType: "task",
        entityId: "task_1",
        createdAt: START,
      });
    });
    const old = { eventId, orgId: ORG, attempt: 1 };
    await t.action(internal.admetosBus.publish, old);
    await t.action(internal.admetosBus.publish, old);
    const rows = await t.run((ctx) => ctx.db.query("admetosOutbox").collect());
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ eventId, status: "pending", type: "com.admetos.operate.task.created" });
  });
});

describe("the copied delivery contract", () => {
  it("has the platform's policy", () => {
    expect({ ...outbox.DELIVERY_POLICY }).toEqual({ ...DEFAULT_DELIVERY_POLICY });
  });

  it("reads every bus answer as the platform does", () => {
    const bodies = [undefined, {}, { code: "unlinked_budget" }, { code: "cycle" }];
    for (const status of [null, 200, 202, 299, 400, 401, 403, 404, 408, 409, 422, 425, 429, 500, 502, 503]) {
      for (const body of bodies) expect(outbox.publishVerdict(status, body)).toBe(publishVerdict(status, body));
    }
  });

  it("makes the same transitions", () => {
    for (let n = 0; n <= 12; n++) expect(outbox.retryDelayMs(n)).toBe(retryDelayMs(n));
    const now = START;
    const rows: DeliveryState[] = [
      newDelivery(now),
      { ...newDelivery(now), attempts: 7, claimId: "c" },
      { ...newDelivery(now), attempts: 2, claimId: "c" },
      { ...newDelivery(now), nextAttemptAt: now + 1 },
      { status: "dead", attempts: 8, nextAttemptAt: now, deadAt: now, lastError: "bus HTTP 503" },
      { status: "sent", attempts: 1, nextAttemptAt: now, sentAt: now },
    ];
    for (const row of rows) {
      expect(outbox.claimDelivery(row, now, "c")).toEqual(claimDelivery(row, now, "c"));
      expect(outbox.redriveDelivery(row, now)).toEqual(redriveDelivery(row, now));
      for (const verdict of ["published", "retry", "dead"] as const) {
        for (const claim of ["c", undefined, "other"]) {
          expect(outbox.settleDelivery(row, claim, verdict, now, "bus HTTP 503")).toEqual(
            settleDelivery(row, claim, verdict, now, "bus HTTP 503"),
          );
        }
      }
    }
  });
});
