import { describe, it, expect, vi } from "vitest";
import { signWebhook } from "../convex/_admetosInbound";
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
  const install = (provider: Kind, expectedRevision = 0, epoch = 0) =>
    f.t.mutation(internal.providers.provision, {
      ...base(provider),
      epoch,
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

const target = (f: F, revision = 1) =>
  f.t.query(internal.providerEvidence.target, {
    source: f.source("poggle", "target", revision),
    taskId: f.taskId,
  });
async function proof(
  f: F,
  serial = 1,
  result: "passed" | "withdrawn" | "failed" = "passed",
  rev = 1,
) {
  return {
    source: f.source("poggle", "proof" + serial, rev),
    ...(await target(f, rev)),
    serial,
    reference: "evidence/" + serial,
    result,
    expires: Date.now() + 60000,
  };
}
async function reopen(f: F) {
  const args = { id: f.id, criterionId: "check0" };
  const state = (await f.owner.query(api.operations.inspect, args))!;
  return f.owner.mutation(api.operations.decide, {
    ...args,
    action: "reopen",
    reason: "Request new verification",
    revision: state.revision,
    token: state.token,
    requestId: "open1",
  });
}
describe("Poggle and the current review", () => {
  it("completes one protected review across repeated visits, worker writes, evidence and outcome", async () => {
    const f = await running();
    const e = await f.send(await f.grant());
    await expect(target(f)).rejects.toThrow();
    await confirm(f, e.effect);
    await f.finish();
    expect((await f.status()).requirements[0].blocker).toBe("Poggle pending");
    await expect(f.review()).rejects.toThrow();
    const body = await proof(f);
    const receive = internal.providerEvidence.ingest;
    await expect(
      f.t.mutation(receive, { ...body, reviewerId: f.terms.ownerId }),
    ).rejects.toThrow(/mismatch/);
    await expect(
      f.t.mutation(receive, { ...body, input: "wrong" }),
    ).rejects.toThrow(/Stale/);
    await expect(
      f.t.mutation(receive, { ...body, expires: 1 }),
    ).rejects.toThrow(/Expired/);
    const saved = await f.t.mutation(receive, body);
    expect(
      await f.t.mutation(receive, {
        ...body,
        source: f.source("poggle", "redelivery"),
      }),
    ).toEqual({ ...saved, replayed: true });
    expect((await f.status()).ready).toBe(false);
    await f.review();
    const { eventId } = await f.accept();
    await f.owner.mutation(api.commitments.observe, {
      id: f.id,
      revision: 1,
      acceptanceId: eventId,
      result: "met",
      reference: "report/1",
      requestId: "result",
    });
    expect(await f.status()).toMatchObject({
      acceptance: "accepted",
      outcome: "met",
    });
    await f.t.mutation(receive, await proof(f, 2, "withdrawn"));
    expect(await f.status()).toMatchObject({
      acceptance: "stale",
      verification: "disputed",
    });
    const view = await f.owner.query(api.operations.inspect, {
      id: f.id,
      criterionId: "check0",
    });
    expect(view).toMatchObject({
      providers: { grant: "Used", minor: 800, limit: 1500 },
      proof: { status: "disputed", reference: "evidence/2" },
      receipts: [{ state: "settled", reference: "receiver/21" }],
      canReopen: true,
    });
    await f.t.mutation(receive, await proof(f, 3));
    expect((await f.status()).ready).toBe(false);
    await reopen(f);
    await expect(f.t.mutation(receive, body)).rejects.toThrow();
    await f.t.mutation(receive, await proof(f, 4));
    await f.review();
    await f.accept();
    expect((await f.status()).acceptance).toBe("accepted");
    const counts = await f.t.run(async (ctx) =>
      Promise.all(
        (
          [
            "executionHandoffs",
            "executionAssignments",
            "executionEffects",
            "providerSpend",
          ] as const
        ).map(async (table) => (await ctx.db.query(table).collect()).length),
      ),
    );
    expect(counts).toEqual([1, 1, 1, 1]);
  });
  it("keeps an unrelated pass when evidence disappears and requires a fresh review after reconnect", async () => {
    const f = await setup(2);
    await attach(f);
    await f.dispatch();
    await acknowledgePlanTask(f.t, BACKEND_KEY, f.taskId);
    const claim = { apiKey: BACKEND_KEY, taskId: f.taskId };
    await f.t.mutation(api.agentApi.claimTask, claim);
    const runId = await f.t.mutation(api.agentApi.startRun, {
      ...claim,
      title: "Review",
    });
    await f.t.mutation(api.agentApi.finishRun, {
      apiKey: BACKEND_KEY,
      runId,
      status: "succeeded",
      summary: "Ready",
    });
    await f.t.mutation(api.agentApi.completeTask, { ...claim, runId });
    await f.complete();
    const old = await proof(f);
    await f.t.mutation(internal.providerEvidence.ingest, old);
    await f.review();
    await f.review(1);
    await f.accept();
    await f.remove("poggle");
    expect((await f.status()).requirements.map((r) => r.verification)).toEqual([
      "stale",
      "passed",
    ]);
    await f.install("poggle", 2);
    expect((await f.status()).requirements[0].proof?.status).toBe("stale");
    await f.t.mutation(
      internal.providerEvidence.ingest,
      await proof(f, 2, "passed", 3),
    );
    expect((await f.status()).ready).toBe(false);
    await f.t.run((ctx) => ctx.db.patch(f.taskId, { title: "Revised" }));
    await expect(
      f.t.mutation(internal.providerEvidence.ingest, {
        ...old,
        source: f.source("poggle", "late", 3),
      }),
    ).rejects.toThrow(/Stale/);
    expect((await f.status()).requirements[1].verification).toBe("passed");
  });
});

it("exercises all 32 combinations of authority, connection, intent, budget and review revision", async () => {
  const trials = [];
  const start = performance.now();
  for (let mask = 0; mask < 32; mask++) {
    const f = await running();
    const held = !!(mask & 1),
      restart = !!(mask & 2),
      change = !!(mask & 4),
      over = !!(mask & 8),
      revised = !!(mask & 16);
    const grant = await f.grant(1, {
      ...f.permission,
      minor: over ? 1501 : 1500,
    });
    if (held) await f.grant(2, null);
    if (restart) {
      await f.pause("govern");
      await f.pause("govern", 2, false);
    }
    if (revised)
      await f.owner.mutation(api.commitments.amend, {
        id: f.id,
        revision: 1,
        reason: "Change the objective",
        requestId: "adjust",
        terms: { ...f.terms, objective: "Review the final report" },
      });
    const intent = change ? { ...f.intent, receiver: "other" } : f.intent;
    const now = performance.now();
    let sent = false;
    try {
      sent = (await f.send(grant, intent)).shouldSend;
    } catch (err) {
      expect(String(err)).toMatch(/Govern|budget/);
    }
    const ms = performance.now() - now;
    expect(sent).toBe(mask === 0);
    const effects = await f.t.run((ctx) =>
      ctx.db.query("executionEffects").collect(),
    );
    const spend = await f.t.run((ctx) =>
      ctx.db.query("providerSpend").collect(),
    );
    expect(effects.length).toBe(sent ? 1 : 0);
    expect(spend.length).toBe(sent ? 1 : 0);
    const inspected = await f.owner.query(api.operations.inspect, {
      id: f.id,
      criterionId: "check0",
    });
    expect(inspected?.providers?.minor).toBe(sent ? 1500 : 0);
    trials.push({
      mask,
      held,
      restart,
      change,
      over,
      revised,
      sent,
      ms,
      records: effects.length,
      reserved: spend[0]?.minor ?? 0,
    });
  }
  if (process.env.OPERATE_SIMULATION === "1")
    console.log(
      "PROVIDER_TRIALS",
      JSON.stringify({ trials, total: performance.now() - start }),
    );
}, 60000);

it("limits signed review delivery to one live installation and immutable visit", async () => {
  const f = await setup();
  const { source, ...fields } = intake(f);
  const { delivery, version, ...scope } = source;
  const key = {
    ...scope,
    provider: "pipes",
    keyId: "pipes1",
    secret: "a".repeat(48),
  };
  const set = (data: unknown) =>
    vi.stubEnv("OPERATE_REVIEW_BINDINGS", JSON.stringify(data));
  const post = async (payload: unknown, secret = key.secret, rev = 1) => {
    const body = JSON.stringify({
      delivery,
      version,
      keyId: key.keyId,
      revision: rev,
      payload,
    });
    const r = await f.t.fetch("/admetos/operate/review", {
      method: "POST",
      body,
      headers: {
        "content-type": "application/json",
        "admetos-signature": await signWebhook(secret, body),
      },
    });
    return r.status;
  };
  try {
    vi.stubEnv("OPERATE_REVIEW_BINDINGS", undefined);
    expect(await post(fields)).toBe(404);
    set([key, { ...key, keyId: "next" }]);
    expect(await post(fields)).toBe(503);
    set([key]);
    expect(await post(fields, "other")).toBe(401);
    expect(await post({ ...fields, source })).toBe(403);
    expect(await post(fields, key.secret, 2)).toBe(409);
    expect(await post({ ...fields, visit: "z".repeat(131072) })).toBe(413);
    expect(
      await f.t.run((ctx) => ctx.db.query("providerWork").collect()),
    ).toHaveLength(0);
    expect(await post(fields)).toBe(204);
    expect(await post(fields)).toBe(204);
    expect(await post({ ...fields, procedure: "changed" })).toBe(409);
    await f.pause("pipes");
    expect(await post(fields)).toBe(409);
    expect(
      await f.t.run((ctx) => ctx.db.query("providerWork").collect()),
    ).toHaveLength(1);
  } finally {
    vi.unstubAllEnvs();
  }
});

describe("reconciling a reserved send", () => {
  async function reserve() {
    const f = await running();
    const decisionId = await f.grant();
    const { effect } = await f.send(decisionId);
    const absent = {
      workspaceId: f.workspaceId,
      receiver: effect.receiver,
      actionKey: effect.actionKey,
      requestDigest: effect.requestDigest,
      sequence: effect.sequence,
      invalidatedSequence: effect.sequence,
      verdict: "absent" as const,
      reference: "receiver/fenced/1",
    };
    const balance = () =>
      f.t.run((ctx) => ctx.db.query("providerSpend").unique());
    const observe = (proof = absent) =>
      f.t.mutation(internal.executionEffects.observe, proof);
    return { f, decisionId, effect, absent, observe, balance };
  }

  it("holds unknown spend through cancellation, releases only on durable absence once", async () => {
    const { f, decisionId, effect, absent, observe, balance } = await reserve();
    await f.t.mutation(internal.executionRecovery.request, {
      workspaceId: f.workspaceId,
      handoffId: effect.handoffId,
      generation: effect.generation,
      requestId: "stop",
      decision: "cancel",
    });
    await f.t.mutation(internal.executionRecovery.sweep, {
      workspaceId: f.workspaceId,
    });
    await expect(f.send(decisionId)).rejects.toThrow(/Stale/);
    await expect(
      observe({ ...absent, invalidatedSequence: 2 }),
    ).rejects.toThrow(/invalidation/);
    expect((await balance())?.minor).toBe(800);
    const replies = await Promise.all([observe(), observe()]);
    expect(replies.map((r) => r.replayed).sort()).toEqual([false, true]);
    expect((await balance())?.minor).toBe(0);
    const view = await f.owner.query(api.operations.inspect, {
      id: f.id,
      criterionId: "check0",
    });
    expect(view?.providers).toMatchObject({ minor: 0, grant: "Released" });
    expect(
      (await f.t.run((ctx) => ctx.db.get(f.taskId)))?.executionHoldId,
    ).toBeUndefined();
    await expect(confirm(f, effect)).rejects.toThrow(/conflict/);
  });

  it("requires a fresh grant for a retry and fences a late receipt", async () => {
    const { f, decisionId, effect, observe, balance } = await reserve();
    const retry = (id: typeof decisionId) =>
      f.t.mutation(internal.executionEffects.begin, {
        ...f.intent,
        apiKey: BACKEND_KEY,
        decisionId: id,
        retryAbsentSequence: effect.sequence,
      });
    await observe();
    await expect(retry(decisionId)).rejects.toThrow(/Govern/);
    const next = await f.grant(2, { ...f.permission, minor: 900 });
    const replacement = await retry(next);
    expect(replacement.shouldSend).toBe(true);
    expect(replacement.effect.sequence).toBe(2);
    await expect(observe()).rejects.toThrow(/mismatch/);
    await confirm(f, replacement.effect);
    expect((await balance())?.minor).toBe(900);
  });

  it("releases the matching debit after a superseding decision, with other spend intact", async () => {
    const { f, effect, observe, balance } = await reserve();
    await f.grant(2, null);
    await f.remove("govern");
    const meter = (await balance())!;
    await f.t.run((ctx) => ctx.db.patch(meter._id, { minor: 1500 }));
    await observe();
    expect((await balance())?.minor).toBe(700);
    expect(
      (await f.t.run((ctx) => ctx.db.get(effect.decisionId!)))?.releasedAt,
    ).toBeDefined();
    expect(
      (
        await f.t.run((ctx) => ctx.db.query("executionEffectEvents").collect())
      ).map((row) => [row.event, row.decisionId]),
    ).toEqual([
      ["intended", effect.decisionId],
      ["absent", effect.decisionId],
    ]);
  });

  it("keeps the hold and evidence unchanged if the balance cannot cover the debit", async () => {
    const { f, effect, observe, balance } = await reserve();
    const meter = (await balance())!;
    await f.t.run((ctx) => ctx.db.patch(meter._id, { minor: 799 }));
    await expect(observe()).rejects.toThrow(/balance mismatch/);
    expect((await balance())?.minor).toBe(799);
    expect((await f.t.run((ctx) => ctx.db.get(effect._id)))?.state).toBe(
      "awaiting",
    );
    expect(
      (await f.t.run((ctx) => ctx.db.get(f.taskId)))?.executionHoldId,
    ).toBe(effect._id);
    expect(
      (await f.t.run((ctx) => ctx.db.get(effect.decisionId!)))?.releasedAt,
    ).toBeUndefined();
  });

  it("keeps a legacy reservation without a verifiable decision link", async () => {
    const { f, effect, observe, balance } = await reserve();
    await f.t.run((ctx) => ctx.db.patch(effect._id, { decisionId: undefined }));
    await observe();
    expect((await balance())?.minor).toBe(800);
  });

  it("never subtracts the latest grant or frees a confirmed reservation", async () => {
    const { f, effect, observe, balance } = await reserve();
    await f.grant(2, { ...f.permission, minor: 100 });
    await confirm(f, effect);
    await expect(observe()).rejects.toThrow(/conflict/);
    expect((await balance())?.minor).toBe(800);
  });
});

it("fences signed deliveries across pause, removal, epoch change and key rotation", async () => {
  const f = await setup();
  const { source, ...payload } = intake(f);
  const { delivery, version, ...scope } = source;
  const old = {
    ...scope,
    provider: "pipes",
    keyId: "previous",
    secret: "a".repeat(48),
  };
  const fresh = {
    ...old,
    epoch: 1,
    revision: 4,
    keyId: "current",
    secret: "b".repeat(48),
  };
  const install = (...keys: (typeof old)[]) =>
    vi.stubEnv("OPERATE_REVIEW_BINDINGS", JSON.stringify(keys));
  const post = async (key: typeof old, secret = key.secret) => {
    const body = JSON.stringify({
      delivery,
      version,
      keyId: key.keyId,
      revision: key.revision,
      payload,
    });
    return (
      await f.t.fetch("/admetos/operate/review", {
        method: "POST",
        body,
        headers: {
          "content-type": "application/json",
          "admetos-signature": await signWebhook(secret, body),
        },
      })
    ).status;
  };
  const counts = () =>
    f.t.run(async (ctx) => [
      (await ctx.db.query("providerDeliveries").collect()).length,
      (await ctx.db.query("providerWork").collect()).length,
    ]);
  try {
    install(old);
    await f.pause("pipes");
    expect(await post(old)).toBe(409);
    await f.remove("pipes", 2);
    expect(await post(old)).toBe(409);
    await f.t.run((ctx) => ctx.db.patch(f.workspaceId, { providerEpoch: 1 }));
    for (const provider of ["pipes", "govern", "poggle"] as const) {
      await f.install(provider, provider === "pipes" ? 3 : 1, 1);
    }
    expect(await post(old)).toBe(409);
    install({ ...fresh, epoch: 0 });
    expect(await post(fresh)).toBe(409);
    install(fresh);
    expect(await post(old)).toBe(401);
    expect(await post(fresh, old.secret)).toBe(401);
    expect(await counts()).toEqual([0, 0]);
    // A stale key accidentally repinned to this generation cannot coexist
    // with the current key, even with a unique key ID and secret.
    const stale = { ...fresh, keyId: old.keyId, secret: old.secret };
    install(stale, fresh);
    expect(await post(stale)).toBe(503);
    expect(await counts()).toEqual([0, 0]);
    install(old, fresh);
    expect(await post(fresh)).toBe(204);
    expect(await post(fresh)).toBe(204);
    expect(await counts()).toEqual([1, 1]);
  } finally {
    vi.unstubAllEnvs();
  }
});

it.each(["retired first", "current first"])(
  "receives a signed visit held across reinstall, %s",
  async (order) => {
    const f = await setup();
    const { source, ...payload } = intake(f);
    const { delivery, version, ...scope } = source;
    const old = {
      ...scope,
      provider: "pipes",
      keyId: "old",
      secret: "o".repeat(48),
    };
    const current = {
      ...old,
      keyId: "new",
      secret: "n".repeat(48),
      revision: 3,
    };
    const prepare = async (key: typeof old) => {
      const body = JSON.stringify({
        delivery: delivery + key.keyId,
        version,
        keyId: key.keyId,
        revision: key.revision,
        payload,
      });
      const signature = await signWebhook(key.secret, body);
      return async () =>
        (
          await f.t.fetch("/admetos/operate/review", {
            method: "POST",
            body,
            headers: {
              "content-type": "application/json",
              "admetos-signature": signature,
            },
          })
        ).status;
    };
    try {
      vi.stubEnv("OPERATE_REVIEW_BINDINGS", JSON.stringify([old]));
      const delayed = await prepare(old);
      await f.remove("pipes");
      await f.install("pipes", 2);
      // Keep both secrets configured. Only the durable generation distinguishes the visits.
      vi.stubEnv("OPERATE_REVIEW_BINDINGS", JSON.stringify([old, current]));
      const live = await prepare(current);
      if (order === "retired first") {
        expect(await delayed()).toBe(409);
        expect(await live()).toBe(204);
      } else {
        expect(await live()).toBe(204);
        expect(await delayed()).toBe(409);
      }
      await f.dispatch();
      expect(await live()).toBe(204);
      expect(await delayed()).toBe(409);
      await f.dispatch();
      await f.t.run(async (ctx) => {
        const rows = await ctx.db.query("providerDeliveries").collect();
        expect(rows.map((r) => r.delivery)).toEqual([delivery + current.keyId]);
        const work = await ctx.db.query("providerWork").collect();
        const hands = await ctx.db.query("executionHandoffs").collect();
        expect(hands).toHaveLength(1);
        expect(work.map((w) => w.handoffId)).toEqual([hands[0]._id]);
        const wakes = await ctx.db.query("agentPingDeliveries").collect();
        expect(
          wakes.filter((w) => w.taskId === f.taskId && w.executionAssignmentId),
        ).toHaveLength(1);
      });
    } finally {
      vi.unstubAllEnvs();
    }
  },
);
