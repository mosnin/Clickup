import { describe, it, expect } from "vitest";
import { api, internal } from "../convex/_generated/api";
import { pilot } from "./support/commitments";
import { BACKEND_KEY, acknowledgePlanTask } from "./support/dispatch";

type Kind = "pipes" | "govern" | "poggle";
async function setup(count = 1) {
  const f = await pilot(count);
  const { workspaceId, spaceId } = f;
  await f.t.run((ctx) =>
    ctx.db.patch(workspaceId, { admetosOrgId: "org_fixture" }),
  );
  const base = (provider: Kind) => ({
    workspaceId,
    spaceId,
    epoch: 0,
    org: "org_fixture",
    installation: "install_" + provider,
    remoteScope: "review",
    version: 1 as const,
  });
  const install = (provider: Kind, expectedRevision = 0) =>
    f.t.mutation(internal.providers.provision, {
      ...base(provider),
      provider,
      reason: "Fixture",
      expectedRevision,
    });
  const links = {
    pipes: await install("pipes"),
    govern: await install("govern"),
    poggle: await install("poggle"),
  };
  const pause = (provider: Kind, revision = 1, paused = true) =>
    f.owner.mutation(api.providers.setPaused, {
      spaceId,
      provider,
      revision,
      paused,
      reason: "Fixture",
    });
  const remove = (provider: Kind, revision = 1) =>
    f.t.mutation(internal.providers.remove, {
      linkId: links[provider].linkId,
      revision,
      reason: "Installation removed",
    });
  const source = (provider: Kind, delivery = "message1", revision = 1) => ({
    ...base(provider),
    revision,
    delivery,
  });
  const discover = () => f.owner.query(api.providers.discover, { spaceId });
  return { ...f, links, source, discover, install, remove, pause };
}
type F = Awaited<ReturnType<typeof setup>>;
describe("scoped provider connections", () => {
  it("discovers capabilities, hides external identities, requires ownership and checks revisions", async () => {
    const f = await setup();
    const { links } = await f.discover();
    expect(links.map((l) => l.status)).toEqual(["active", "active", "active"]);
    const other = await f.reviewer.query(api.providers.discover, {
      spaceId: f.spaceId,
    });
    expect(other.owner).toBe(false);
    expect(JSON.stringify(other)).not.toMatch(/install_|org_fixture|Fixture/);
    await expect(
      f.reviewer.mutation(api.providers.setPaused, {
        spaceId: f.spaceId,
        provider: "pipes",
        revision: 1,
        paused: true,
        reason: "Stop",
      }),
    ).rejects.toThrow(/owner/);
    await f.pause("pipes");
    await expect(f.pause("pipes")).rejects.toThrow(/Stale/);
    await f.pause("pipes", 2, false);
    await f.remove("pipes", 3);
    await expect(f.pause("pipes", 4, false)).rejects.toThrow();
    expect((await f.discover()).links.map((l) => l.status)).toEqual([
      "removed",
      "active",
      "active",
    ]);
    expect((await f.install("pipes", 4)).revision).toBe(5);
    expect((await f.discover()).links[0].history.map((e) => e.state)).toEqual([
      "active",
      "removed",
      "active",
      "paused",
      "active",
    ]);
  });
  it("fences old installations and prevents scope changes affecting local tasks", async () => {
    const f = await setup();
    await f.t.run((ctx) => ctx.db.patch(f.workspaceId, { providerEpoch: 1 }));
    expect(
      (await f.discover()).links.every((l) => l.status === "unavailable"),
    ).toBe(true);
    await expect(f.install("pipes", 1)).rejects.toThrow();
    await f.complete();
    await f.review();
    await f.accept();
    expect((await f.status()).acceptance).toBe("accepted");
  });
  it("refuses private spaces and revokes discovery with membership", async () => {
    const f = await setup();
    await f.t.run((ctx) => ctx.db.patch(f.spaceId, { private: true }));
    await expect(f.install("pipes", 1)).rejects.toThrow();
    await expect(
      f.reviewer.query(api.providers.discover, { spaceId: f.spaceId }),
    ).rejects.toThrow();
    await f.t.run(async (ctx) => {
      await ctx.db.patch(f.spaceId, { private: false });
      await ctx.db.delete(f.membership);
    });
    await expect(
      f.reviewer.query(api.providers.discover, { spaceId: f.spaceId }),
    ).rejects.toThrow();
  });
});

function intake(f: F, i = 0) {
  return {
    source: f.source("pipes", "visit" + i),
    run: "run1",
    visit: "visit" + i,
    responsibility: "audit",
    procedure: "review@3",
    subjectRevision: "rev1",
    dispatcher: "operate" as const,
    due: f.terms.deadline,
    commitmentId: f.id,
    criterionId: "check" + i,
    planId: f.planId,
    taskId: f.taskIds[i],
  };
}
function attach(f: F, args = intake(f)) {
  return f.t.mutation(internal.providerIntake.attach, args);
}
describe("Pipes visits", () => {
  it("pins one occurrence across transport retries, conflicts and independent loop visits", async () => {
    const f = await setup(2);
    const args = intake(f);
    const first = await attach(f);
    const replay = await attach(f, {
      ...args,
      source: f.source("pipes", "delivery2"),
    });
    expect(replay).toEqual({ ...first, replayed: true });
    await expect(attach(f, { ...args, procedure: "changed" })).rejects.toThrow(
      /Delivery conflict/,
    );
    await expect(
      attach(f, {
        ...args,
        procedure: "changed",
        source: f.source("pipes", "delivery3"),
      }),
    ).rejects.toThrow(/Occurrence conflict/);
    expect((await attach(f, intake(f, 1))).handoffId).not.toBe(first.handoffId);
    expect(
      await f.t.run((ctx) => ctx.db.query("executionHandoffs").collect()),
    ).toHaveLength(2);
    expect(
      await f.t.run((ctx) => ctx.db.query("executionAssignments").collect()),
    ).toHaveLength(0);
    await f.dispatch();
    await f.dispatch();
    const wakes = await f.t.run((ctx) =>
      ctx.db.query("agentPingDeliveries").collect(),
    );
    expect(
      wakes.filter((w) => w.taskId === f.taskId && w.executionAssignmentId),
    ).toHaveLength(1);
  });
  it("holds only integrated work during an outage and resumes without a second responsibility", async () => {
    const f = await setup(2);
    const saved = await attach(f);
    await f.remove("pipes");
    const preview = await f.preview();
    expect(preview.skipped).toContainEqual(
      expect.objectContaining({ reason: "provider_unavailable" }),
    );
    expect(preview.recommendations.map((r) => r.taskId)).toEqual([
      f.taskIds[1],
    ]);
    await expect(attach(f)).rejects.toThrow(/unavailable/);
    await f.install("pipes", 2);
    expect(
      await attach(f, { ...intake(f), source: f.source("pipes", "replay", 3) }),
    ).toMatchObject({ handoffId: saved.handoffId, replayed: true });
    expect((await f.preview()).recommendations[0].taskId).toBe(f.taskId);
  });
  it("rejects a changed mapping, a mismatched task and a silent downgrade", async () => {
    const f = await setup(2);
    await expect(
      attach(f, {
        ...intake(f),
        source: { ...f.source("pipes"), remoteScope: "other" },
      }),
    ).rejects.toThrow();
    await expect(
      attach(f, { ...intake(f), taskId: f.taskIds[1] }),
    ).rejects.toThrow();
    await attach(f);
    await expect(
      f.owner.mutation(api.commitments.amend, {
        id: f.id,
        revision: 1,
        reason: "Remove criterion",
        requestId: "edit",
        terms: { ...f.terms, requirements: [f.terms.requirements[1]] },
      }),
    ).rejects.toThrow(/linked provider/);
  });
});

async function running() {
  const f = await setup();
  await attach(f);
  await f.dispatch();
  await acknowledgePlanTask(f.t, BACKEND_KEY, f.taskId);
  const claim = { apiKey: BACKEND_KEY, taskId: f.taskId };
  await f.t.mutation(api.agentApi.claimTask, claim);
  const runId = await f.t.mutation(api.agentApi.startRun, {
    ...claim,
    title: "Review",
  });
  const handoff = (await f.t.run((ctx) =>
    ctx.db.query("executionHandoffs").unique(),
  ))!;
  const attempt = {
    assignmentId: handoff.currentAssignmentId!,
    generation: handoff.generation,
  };
  const intent = {
    ...attempt,
    action: "record",
    receiver: "isolated",
    content: "review v1",
    revision: 0,
  };
  const permission = {
    ...intent,
    principal: f.backendId,
    commitmentRevision: 1,
    policyVersion: 0,
    expires: Date.now() + 60000,
    minor: 800,
    currency: "USD",
  };
  const grant = (
    serial = 1,
    p: typeof permission | null = permission,
    rev = 1,
  ) =>
    f.t.mutation(internal.providerAuthority.record, {
      source: f.source("govern", "decision" + serial, rev),
      taskId: f.taskId,
      serial,
      mandate: "budget-v3",
      decision: p ? { kind: "allow", permission: p } : { kind: "hold" },
    });
  const send = (decisionId?: Awaited<ReturnType<typeof grant>>, i = intent) =>
    f.t.mutation(internal.executionEffects.begin, {
      apiKey: BACKEND_KEY,
      ...i,
      decisionId,
    });
  const finish = async () => {
    await f.t.mutation(api.agentApi.finishRun, {
      apiKey: BACKEND_KEY,
      runId,
      status: "succeeded",
      summary: "Ready",
    });
    await f.t.mutation(api.agentApi.completeTask, { ...claim, runId });
  };
  return { ...f, attempt, permission, grant, send, finish, intent };
}
type Run = Awaited<ReturnType<typeof running>>;
async function confirm(f: Run, e: Awaited<ReturnType<Run["send"]>>["effect"]) {
  return f.t.mutation(internal.executionEffects.observe, {
    workspaceId: f.workspaceId,
    receiver: e.receiver,
    actionKey: e.actionKey,
    requestDigest: e.requestDigest,
    sequence: e.sequence,
    verdict: "confirmed",
    reference: "receiver/21",
  });
}
describe("Govern decisions at the send boundary", () => {
  it("rejects missing or retired mandates and changed intents, with no send or debit", async () => {
    const f = await running();
    await expect(f.send()).rejects.toThrow(/Govern/);
    const id = await f.grant();
    await expect(
      f.send(id, { ...f.intent, content: "changed" }),
    ).rejects.toThrow(/Govern/);
    await f.grant(2, null);
    await expect(f.send(id)).rejects.toThrow(/Govern/);
    await expect(f.grant()).rejects.toThrow(/Stale/);
    expect(
      await f.t.run((ctx) => ctx.db.query("providerSpend").collect()),
    ).toHaveLength(0);
    expect(
      await f.t.run((ctx) => ctx.db.query("executionEffects").collect()),
    ).toHaveLength(0);
  });
  it("does not restore an old approval after reconnect, accepts lookup while offline, charges once", async () => {
    const f = await running();
    const id = await f.grant();
    await f.pause("govern");
    await expect(f.send(id)).rejects.toThrow(/unavailable/);
    await f.pause("govern", 2, false);
    await expect(f.send(id)).rejects.toThrow(/Govern/);
    const fresh = await f.grant(2, f.permission, 3);
    const [a, b] = await Promise.all([f.send(fresh), f.send(fresh)]);
    expect([a.shouldSend, b.shouldSend].sort()).toEqual([false, true]);
    await f.remove("govern", 3);
    await f.t.mutation(internal.executionEffects.uncertain, {
      ...f.attempt,
      effectId: a.effect._id,
      sequence: a.effect.sequence,
    });
    await confirm(f, a.effect);
    expect((await f.send(fresh)).shouldSend).toBe(false);
    expect(
      await f.t.run((ctx) => ctx.db.query("providerSpend").collect()),
    ).toMatchObject([{ minor: 800 }]);
    expect(
      (await f.t.run((ctx) => ctx.db.get(f.taskId)))?.executionHoldId,
    ).toBeUndefined();
  });
  it("rechecks the aggregate budget across separate mandates", async () => {
    const f = await running();
    const first = await f.send(await f.grant());
    await confirm(f, first.effect);
    const action = "second";
    const id = await f.grant(2, { ...f.permission, action });
    await expect(f.send(id, { ...f.intent, action })).rejects.toThrow(/budget/);
    const exact = await f.grant(3, { ...f.permission, action, minor: 700 });
    expect((await f.send(exact, { ...f.intent, action })).shouldSend).toBe(
      true,
    );
    expect(
      await f.t.run((ctx) => ctx.db.query("providerSpend").collect()),
    ).toMatchObject([{ minor: 1500 }]);
  });
});
