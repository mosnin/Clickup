import { describe, expect, it } from "vitest";
import { convexTest } from "convex-test";
import schema from "../convex/schema";
import { api } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { sha256Hex } from "../convex/_agentAuth";
import { buildEnvelope, type BusEventRow } from "../convex/_admetosBus";
import { correctionClaim, personGrader } from "../convex/_admetosClaims";
import manifest from "../public/.well-known/admetos-app.json";
import { formatResults, LINKED_SUBJECT, runConformance } from "./support/admetos-conformance/index.js";

// Corrections (ADR 0056): a person taking back an Admetos agent's decision, or
// putting back a task the agent changed, publishes `claim.graded` refuted, once
// per record, with nothing anyone typed in it. The grader is the person as
// Admetos names them (ADR 0061): their usr_ subject when they signed in with
// Admetos, else Operate's own member URN.

const modules = import.meta.glob("../convex/**/*.*s");
const ALICE = { subject: "user_alice" };
const ALICE_GRADER = "urn:admetos:operate:member:user_alice";
const ORG = "org_corrections1";
const ADMETOS_AGENT = "agt_corr_agent01";
const TYPED = ["Ship on Friday?", "Yes, Friday", "Going with Friday", "Secret roadmap item", "Renamed by the agent"];

async function seed(ALICE = { subject: "user_alice" }) {
  const t = convexTest(schema, modules);
  const workspaceId = await t.run(async (ctx) => {
    await ctx.db.insert("users", { clerkId: ALICE.subject, email: "alice@example.com", name: "Alice" });
    const id = await ctx.db.insert("workspaces", { name: "Acme", slug: "acme", ownerClerkId: ALICE.subject, createdAt: Date.now() });
    await ctx.db.insert("memberships", { userClerkId: ALICE.subject, workspaceId: id, role: "owner", joinedAt: Date.now() });
    return id;
  });
  const alice = t.withIdentity(ALICE);
  const spaceId = await alice.mutation(api.spaces.create, { name: "HQ", parentType: "workspace", parentId: workspaceId });
  const projectId = await alice.mutation(api.projects.create, { spaceId, name: "Launch" });
  const listId = await alice.mutation(api.lists.create, { parentType: "project", parentId: projectId, name: "Work" });
  const keys: Record<string, string> = {};
  await t.run(async (ctx) => {
    for (const [name, admetosAgentId] of [["admetos", ADMETOS_AGENT], ["plain", undefined]] as const) {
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
      const key = `cua_test_corr_${name}`;
      await ctx.db.insert("agentKeys", { agentId: id, keyHash: sha256Hex(key), keyPrefix: key.slice(0, 12), createdAt: Date.now() });
      keys[name] = key;
    }
  });
  return { t, alice, projectId, listId, keys };
}
type State = Awaited<ReturnType<typeof seed>>;

const graded = (s: State) =>
  s.t.run(async (ctx) => (await ctx.db.query("events").collect()).filter((e) => e.type === "claim.graded"));

/** The corrections, beside a claim.made from an agent's expectation: the kit asks for one event of each declared claim type. */
async function conforms(s: State, rows: BusEventRow[]) {
  const questionId = await s.alice.mutation(api.plans.ask, { projectId: s.projectId, body: "Will it hold?" });
  const { nodeId } = await s.alice.mutation(api.plans.decide, { questionId, body: "Yes." });
  await s.t.mutation(api.agentApi.planExpect, {
    apiKey: s.keys.admetos!,
    decisionId: nodeId as Id<"planNodes">,
    query: { from: "tasks", filter: { status: "open" }, measure: "count" },
    direction: "down",
    dueAt: Date.now() + 3_600_000,
  });
  const made = await s.t.run(async (ctx) => (await ctx.db.query("events").collect()).filter((e) => e.type === "claim.made"));
  const events = await Promise.all(rows.map((r) => buildEnvelope(r, ORG)));
  const all = [...events, ...(await Promise.all(made.map((r) => buildEnvelope(r, ORG))))];
  const { results } = await runConformance({
    manifest,
    claimEvents: async () => all,
    objectEvents: async () => all,
    // A person who signed in with Admetos takes back an agent's decision.
    linkedPersonClaimEvents: async (subject) => {
      const linked = await seed({ subject });
      const decisionId = await agentDecides(linked, linked.keys.admetos!);
      await linked.alice.mutation(api.plans.retract, { nodeId: decisionId });
      return Promise.all((await graded(linked)).map((r) => buildEnvelope(r, ORG)));
    },
  });
  const rules = ["objects.events-name-their-record", "claims.events-valid", "claims.linked-person-graded-by-subject"];
  expect(formatResults(results.filter((r) => rules.includes(r.id)))).toBe(rules.map((id) => `ok   ${id}`).join("\n"));
  return events;
}

async function agentDecides(s: State, key: string) {
  const questionId = await s.alice.mutation(api.plans.ask, { projectId: s.projectId, body: TYPED[0]! });
  const optionId = await s.alice.mutation(api.plans.addOption, { questionId, body: TYPED[1]! });
  const { nodeId } = await s.t.mutation(api.agentApi.planDecide, { apiKey: key, questionId, chosenOptionId: optionId, body: TYPED[2]! });
  return nodeId as Id<"planNodes">;
}

describe("a person rejecting an agent's decision", () => {
  it("publishes one refuted claim the conformance kit accepts", async () => {
    const s = await seed();
    const decisionId = await agentDecides(s, s.keys.admetos!);
    await s.alice.mutation(api.plans.retract, { nodeId: decisionId });
    await s.alice.mutation(api.plans.retract, { nodeId: decisionId });
    const rows = await graded(s);
    expect(rows).toHaveLength(1);
    const [e] = await conforms(s, rows);
    const id = `urn:admetos:operate:claim:correction.reject.decision.${decisionId}`;
    expect(e!.subject).toBe(id);
    expect(e!.data).toMatchObject({
      claim: { id, subject: `urn:admetos:operate:decision:${decisionId}`, claimant: { kind: "agent", id: ADMETOS_AGENT }, check: { kind: "attest", attester: { kind: "person" } } },
      verdict: { claim: id, outcome: "refuted", grader: { kind: "person", id: ALICE_GRADER }, observed: false },
      object: { is: "claim", state: "graded", outcome: "refuted" },
    });
    const text = JSON.stringify(e);
    for (const typed of TYPED) expect(text).not.toContain(typed);
    expect(await s.alice.query(api.objects.locate, { kind: "claim", id: id.split(":").pop()! })).toBe(`/dashboard/p/${s.projectId}/plan`);
  });

  it("publishes nothing for a person's own decision or an agent Admetos does not know", async () => {
    const s = await seed();
    const plain = await agentDecides(s, s.keys.plain!);
    await s.alice.mutation(api.plans.retract, { nodeId: plain });
    const questionId = await s.alice.mutation(api.plans.ask, { projectId: s.projectId, body: "Mine?" });
    const { nodeId } = await s.alice.mutation(api.plans.decide, { questionId, body: "Mine." });
    await s.alice.mutation(api.plans.retract, { nodeId });
    expect(await graded(s)).toEqual([]);
  });
});

describe("a person reverting an agent's change to a task", () => {
  it("puts the task back and publishes one refuted claim, however often it is reverted", async () => {
    const s = await seed();
    const taskId = await s.alice.mutation(api.tasks.create, { listId: s.listId, title: TYPED[3]! });
    await s.t.mutation(api.agentApi.updateTask, { apiKey: s.keys.admetos!, taskId, title: TYPED[4]!, priority: "urgent" });
    await s.alice.mutation(api.tasks.revertAgentChange, { taskId });
    const task = await s.t.run((ctx) => ctx.db.get(taskId));
    expect(task).toMatchObject({ title: TYPED[3] });
    expect(task?.priority ?? null).toBeNull();
    expect(task?.agentChange).toBeUndefined();

    // Nothing left to revert, then a second change and a second revert: the task goes back, the claim stays one.
    await expect(s.alice.mutation(api.tasks.revertAgentChange, { taskId })).rejects.toThrow(/No agent change/);
    await s.t.mutation(api.agentApi.updateTask, { apiKey: s.keys.admetos!, taskId, title: TYPED[4]! });
    await s.alice.mutation(api.tasks.revertAgentChange, { taskId });
    expect((await s.t.run((ctx) => ctx.db.get(taskId)))?.title).toBe(TYPED[3]);

    const rows = await graded(s);
    expect(rows).toHaveLength(1);
    const [e] = await conforms(s, rows);
    expect(e!.subject).toBe(`urn:admetos:operate:claim:correction.revert.task.${taskId}`);
    const text = JSON.stringify(e);
    for (const typed of TYPED) expect(text).not.toContain(typed);
  });

  it("refuses when someone changed the task since, and a person's edit is never revertible", async () => {
    const s = await seed();
    const taskId = await s.alice.mutation(api.tasks.create, { listId: s.listId, title: "Original" });
    await s.t.mutation(api.agentApi.updateTask, { apiKey: s.keys.admetos!, taskId, title: "Agent's" });
    await s.alice.mutation(api.tasks.update, { taskId, title: "Alice's" });
    await expect(s.alice.mutation(api.tasks.revertAgentChange, { taskId })).rejects.toThrow(/changed since/);
    expect((await s.t.run((ctx) => ctx.db.get(taskId)))?.title).toBe("Alice's");
    expect(await graded(s)).toEqual([]);
  });
});

describe("the correction, built", () => {
  const at = Date.parse("2026-12-01T00:00:00Z");
  const base = { kind: "revert" as const, work: { kind: "task" as const, id: "k17task" }, agent: ADMETOS_AGENT, workAt: at, at: at + 1000, by: "user_alice" };
  it("is not published outside the window or for an agent Admetos does not name", () => {
    expect(correctionClaim(base)).not.toBeNull();
    expect(correctionClaim({ ...base, at: at + 31 * 86_400_000 })).toBeNull();
    expect(correctionClaim({ ...base, agent: "k17agent" })).toBeNull();
    expect(correctionClaim({ ...base, work: { kind: "task", id: "x".repeat(120) } })).toBeNull();
  });

  it("names a person by their Admetos subject, else as Operate's member, else not at all", () => {
    expect(personGrader(LINKED_SUBJECT)).toBe(LINKED_SUBJECT);
    expect(personGrader("user_2abcDEF")).toBe("urn:admetos:operate:member:user_2abcDEF");
    // A Clerk id never takes the shape of an Admetos subject, so it is never mistaken for one.
    expect(personGrader("usr_short")).toBe("urn:admetos:operate:member:usr_short");
    expect(personGrader("")).toBeNull();
    expect(personGrader("has space")).toBeNull();
    expect(correctionClaim({ ...base, by: "" })).toBeNull();
    expect(correctionClaim({ ...base, by: LINKED_SUBJECT })?.verdict.grader).toEqual({ kind: "person", id: LINKED_SUBJECT });
  });
});
