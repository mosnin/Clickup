import { describe, expect, it } from "vitest";
import { convexTest } from "convex-test";
import schema from "../convex/schema";
import { api, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { sha256Hex } from "../convex/_agentAuth";
import { buildEnvelope, type BusEventRow } from "../convex/_admetosBus";
import {
  CLAIM_MAX_HORIZON_MS,
  expectationClaim,
  expectationVerdict,
} from "../convex/_admetosClaims";
import { withReceipt } from "../convex/_admetosTrace";
import manifest from "../public/.well-known/admetos-app.json";
import { formatResults, runConformance } from "./support/admetos-conformance/index.js";

// Claims on the Admetos bus (ADR 0030): an agent that records an expectation
// on a decision makes a claim, and calibration grades it. Both go out as
// events, built here from the rows Operate really writes and checked with the
// vendored conformance kit's own claim rules.

const modules = import.meta.glob("../convex/**/*.*s");
const ALICE = { subject: "user_alice" };
const HOUR = 3_600_000;
const ORG = "org_claims01";
const ADMETOS_AGENT = "agt_claims_agent01";
const OPEN_TASKS = { from: "tasks", filter: { status: "open" }, measure: "count" };
// Text a person or agent typed: none of it may leave in a claim event.
const TYPED = ["Do we cut scope?", "Yes, drop the import", "Dropping it", "fewer open tasks, I think"];

async function seed() {
  const t = convexTest(schema, modules);
  const workspaceId = await t.run(async (ctx) => {
    await ctx.db.insert("users", { clerkId: ALICE.subject, email: "alice@example.com", name: "Alice" });
    const id = await ctx.db.insert("workspaces", {
      name: "Acme",
      slug: "acme",
      ownerClerkId: ALICE.subject,
      createdAt: Date.now(),
    });
    await ctx.db.insert("memberships", {
      userClerkId: ALICE.subject,
      workspaceId: id,
      role: "owner",
      joinedAt: Date.now(),
    });
    return id;
  });
  const alice = t.withIdentity(ALICE);
  const spaceId = await alice.mutation(api.spaces.create, {
    name: "HQ",
    parentType: "workspace",
    parentId: workspaceId,
  });
  const projectId = await alice.mutation(api.projects.create, { spaceId, name: "Launch" });
  const listId = await alice.mutation(api.lists.create, {
    parentType: "project",
    parentId: projectId,
    name: "Work",
  });
  for (let i = 0; i < 3; i += 1) {
    await alice.mutation(api.tasks.create, { listId, title: `Task ${i}` });
  }
  const keys: Record<string, string> = {};
  await t.run(async (ctx) => {
    for (const [name, admetosAgentId] of [
      ["admetos", ADMETOS_AGENT],
      ["plain", undefined],
    ] as const) {
      const id = await ctx.db.insert("agents", {
        name: `Agent ${name}`,
        parentType: "workspace",
        parentId: workspaceId,
        createdByClerkId: ALICE.subject,
        createdAt: Date.now(),
        status: "active",
        role: "member",
        dailyActionLimit: 2000,
        ...(admetosAgentId ? { admetosAgentId } : {}),
      });
      const key = `cua_test_claims_${name}`;
      await ctx.db.insert("agentKeys", {
        agentId: id,
        keyHash: sha256Hex(key),
        keyPrefix: key.slice(0, 12),
        createdAt: Date.now(),
      });
      keys[name] = key;
    }
  });
  return { t, alice, workspaceId, projectId, listId, keys };
}

async function decide(state: Awaited<ReturnType<typeof seed>>) {
  const questionId = await state.alice.mutation(api.plans.ask, {
    projectId: state.projectId,
    body: TYPED[0]!,
  });
  const optionId = await state.alice.mutation(api.plans.addOption, { questionId, body: TYPED[1]! });
  const { nodeId } = await state.alice.mutation(api.plans.decide, {
    questionId,
    chosenOptionId: optionId,
    body: TYPED[2]!,
  });
  return nodeId as Id<"planNodes">;
}

async function claimRows(state: Awaited<ReturnType<typeof seed>>) {
  return await state.t.run(async (ctx) =>
    (await ctx.db.query("events").collect()).filter((e) => e.type.startsWith("claim.")),
  );
}

/** Make the expectation due now, the way the calibration suite does. */
async function makeDue(state: Awaited<ReturnType<typeof seed>>, decisionId: Id<"planNodes">) {
  await state.t.run(async (ctx) => {
    await ctx.db.patch(decisionId, { expectationDueAt: Date.now() - 1 });
  });
  await state.t.mutation(internal.calibration.gradeDue, {});
}

async function envelopes(rows: BusEventRow[]) {
  return Promise.all(rows.map((r) => buildEnvelope(r, ORG)));
}

describe("an agent's expectation as a claim", () => {
  it("publishes claim.made and claim.graded the conformance kit accepts", async () => {
    const state = await seed();
    const decisionId = await decide(state);
    await state.t.mutation(api.agentApi.planExpect, {
      apiKey: state.keys.admetos!,
      decisionId,
      query: OPEN_TASKS,
      direction: "at_most",
      target: 2,
      dueAt: Date.now() + HOUR,
      note: TYPED[3]!,
    });
    // Nothing closes, so three open tasks stay three: the claim is missed,
    // the verdict a track record most needs to carry.
    await makeDue(state, decisionId);

    const rows = await claimRows(state);
    expect(rows.map((r) => r.type)).toEqual(["claim.made", "claim.graded"]);
    const [made, graded] = await envelopes(rows);
    expect(made?.type).toBe("com.admetos.operate.claim.made");
    expect(graded?.type).toBe("com.admetos.operate.claim.graded");

    const claim = (made!.data as { claim: Record<string, unknown> }).claim;
    expect(made!.subject).toBe(claim.id);
    expect(claim).toMatchObject({
      subject: `urn:admetos:operate:decision:${decisionId}`,
      claimant: { kind: "agent", id: ADMETOS_AGENT },
      check: { kind: "measure", direction: "at_most", threshold: 2, baseline: 3 },
      capability: { app: "operate", tool: "record_expectation" },
    });
    expect(graded!.data).toMatchObject({
      claim,
      verdict: { claim: claim.id, outcome: "missed", observed: 3, grader: { kind: "probe" } },
      object: { is: "claim", state: "graded", outcome: "missed" },
    });

    const text = JSON.stringify([made, graded]);
    for (const typed of TYPED) expect(text).not.toContain(typed);

    const { results } = await runConformance({
      manifest,
      claimEvents: async () => [made, graded],
      objectEvents: async () => [made, graded],
    });
    const rules = ["manifest.valid", "objects.events-name-their-record", "claims.events-valid"];
    const ran = results.filter((r) => rules.includes(r.id));
    expect(formatResults(ran)).toBe(rules.map((id) => `ok   ${id}`).join("\n"));
  });

  it("names the gateway's policy receipt for the call that made it", async () => {
    const state = await seed();
    const decisionId = await decide(state);
    const receipt = "pdr_claims_receipt.1";
    await state.t.mutation(api.agentApi.planExpect, {
      apiKey: withReceipt(state.keys.admetos!, receipt),
      decisionId,
      query: OPEN_TASKS,
      direction: "down",
      dueAt: Date.now() + HOUR,
    });
    await makeDue(state, decisionId);
    const [made, graded] = await envelopes(await claimRows(state));
    const claim = (made!.data as { claim: Record<string, unknown> }).claim;
    expect(claim.receiptId).toBe(receipt);
    expect((graded!.data as { claim: Record<string, unknown> }).claim.receiptId).toBe(receipt);
    const { results } = await runConformance({ manifest, claimEvents: async () => [made, graded] });
    const ran = results.filter((r) => r.id === "claims.events-valid");
    expect(formatResults(ran)).toBe("ok   claims.events-valid");

    // Without one, the claim says nothing about a receipt.
    const again = await decide(state);
    await state.t.mutation(api.agentApi.planExpect, {
      apiKey: state.keys.admetos!,
      decisionId: again,
      query: OPEN_TASKS,
      direction: "down",
      dueAt: Date.now() + HOUR,
    });
    const rows = (await claimRows(state)).filter((r) => r.type === "claim.made");
    const last = (rows.at(-1)!.payload as { claim: Record<string, unknown> }).claim;
    expect(last).not.toHaveProperty("receiptId");
  });

  it("keeps the claim of an agent Admetos does not know in Operate", async () => {
    const state = await seed();
    const decisionId = await decide(state);
    await state.t.mutation(api.agentApi.planExpect, {
      apiKey: state.keys.plain!,
      decisionId,
      query: OPEN_TASKS,
      direction: "down",
      dueAt: Date.now() + HOUR,
    });
    await makeDue(state, decisionId);
    expect(await claimRows(state)).toEqual([]);
    const row = await state.t.run(async (ctx) => ctx.db.get(decisionId));
    expect(row?.outcome?.verdict).toBe("missed");
  });

  it("never makes a person a claimant", async () => {
    const state = await seed();
    const decisionId = await decide(state);
    await state.alice.mutation(api.calibration.attach, {
      decisionId,
      query: OPEN_TASKS,
      direction: "down",
      dueAt: Date.now() + HOUR,
    });
    await makeDue(state, decisionId);
    expect(await claimRows(state)).toEqual([]);
  });

  it("keeps a published claim on the record until it is checked", async () => {
    const state = await seed();
    const decisionId = await decide(state);
    await state.t.mutation(api.agentApi.planExpect, {
      apiKey: state.keys.admetos!,
      decisionId,
      query: OPEN_TASKS,
      direction: "down",
      dueAt: Date.now() + HOUR,
    });
    await expect(state.alice.mutation(api.calibration.detach, { decisionId })).rejects.toThrow(
      /stays on the record/,
    );
  });

  it("opens a claim on its decision's plan", async () => {
    const state = await seed();
    const decisionId = await decide(state);
    await state.t.mutation(api.agentApi.planExpect, {
      apiKey: state.keys.admetos!,
      decisionId,
      query: OPEN_TASKS,
      direction: "down",
      dueAt: Date.now() + HOUR,
    });
    const [made] = await claimRows(state);
    const id = ((made!.payload as { claim: { id: string } }).claim.id).split(":").pop()!;
    expect(await state.alice.query(api.objects.locate, { kind: "claim", id })).toBe(
      `/dashboard/p/${state.projectId}/plan`,
    );
    expect(await state.t.query(api.objects.locate, { kind: "claim", id })).toBeNull();
  });
});

describe("the claim, built", () => {
  const base = {
    decisionId: "k17decision",
    admetosAgentId: ADMETOS_AGENT,
    direction: "down" as const,
    target: undefined,
    baseline: 4,
    madeAt: Date.parse("2026-12-01T00:00:00Z"),
    dueAt: Date.parse("2026-12-15T00:00:00Z"),
  };

  it("is generated, never typed", () => {
    expect(expectationClaim(base)?.statement).toBe("The decision's measure goes down by 2026-12-15.");
    expect(expectationClaim({ ...base, direction: "at_least", target: 7 })?.check).toEqual({
      kind: "measure",
      query: "expectation.k17decision",
      direction: "at_least",
      threshold: 7,
      baseline: 4,
    });
  });

  it("is not published when the contract could not hold it", () => {
    expect(expectationClaim({ ...base, admetosAgentId: undefined })).toBeNull();
    expect(expectationClaim({ ...base, admetosAgentId: "k17agent" })).toBeNull();
    expect(expectationClaim({ ...base, baseline: null })).toBeNull();
    expect(expectationClaim({ ...base, dueAt: base.madeAt + CLAIM_MAX_HORIZON_MS + 1 })).toBeNull();
  });

  it("carries a receipt only in the contract's shape", () => {
    expect(expectationClaim({ ...base, receiptId: "pdr_memory_3" })?.receiptId).toBe("pdr_memory_3");
    for (const bad of ["", "pdr 3", "x".repeat(101)]) {
      expect(expectationClaim({ ...base, receiptId: bad })).not.toHaveProperty("receiptId");
    }
  });

  it("settles with what it read, or says it could not", () => {
    const claim = expectationClaim(base)!;
    expect(expectationVerdict(claim, "met", 2, base.dueAt)).toMatchObject({ outcome: "met", observed: 2 });
    const none = expectationVerdict(claim, "unevaluable", undefined, base.dueAt);
    expect(none.outcome).toBe("unevaluable");
    expect(none).not.toHaveProperty("observed");
  });
});
