import { receiptFor } from "./poggle.mjs";
import { cancelBeforeSend } from "./cancel.mjs";
import { lostAck } from "./receiver.mjs";
import { createHmac } from "node:crypto";
import assert from "node:assert/strict";
import { random } from "./isolated.mjs";

export async function review(
  { client, site, directory, configure, restart },
  fixture,
  cancel = false,
) {
  const {
    db,
    owner,
    reviewer,
    plan,
    worker,
    otherWorker,
    ids,
    workspaceId,
    spaceId,
    org,
  } = await fixture(client, "pilot");
  const { planId, taskId, dispatch, second } = await plan("review", [
    "verify",
    "write",
  ]);
  const reviewerId = "pilotreviewer",
    criterionId = "check0",
    subjectRevision = "a".repeat(64);
  const due = Date.now() + 86400000;
  const facts = () => client().query("pilotSeed:facts");
  await owner.mutation("commitments:setEnabled", {
    workspaceId,
    enabled: true,
  });
  const { id } = await owner.mutation("commitments:create", {
    requestId: "pilot",
    source: { kind: "plan", id: planId },
    terms: {
      ownerId: "pilotowner",
      objective: "Review pinned revision",
      deadline: due,
      timeZone: "America/New_York",
      importance: "protected",
      constraints: ["Only the disposable receiver"],
      budget: { minor: 1500, currency: "USD" },
      horizonMs: 3600000,
      requirements: [
        {
          id: criterionId,
          taskId,
          criterion: "Review candidate",
          subjectRevision,
          evidence: "Signed review",
          reviewerId,
        },
        {
          id: "check1",
          taskId: second,
          criterion: "Record context",
          subjectRevision,
          evidence: "Local review",
          reviewerId,
        },
      ],
    },
  });
  const endpoint = (provider) => ({
    workspaceId,
    spaceId,
    org,
    epoch: 0,
    remoteScope: "review",
    installation: "install_" + provider,
  });
  const requiredChecks = [
    "oneWrite",
    "oneReservation",
    "verifiedLookup",
    "sameRevision",
  ];
  const checks = requiredChecks.map((key) => ({ key, result: "pass" }));
  const keys = ["pipes", "govern", "poggle"].map((provider) => ({
    ...endpoint(provider),
    provider,
    keyId: provider,
    secret: random(),
    revision: 1,
    ...(provider === "poggle" ? { reviewerId, requiredChecks } : {}),
  }));
  for (const { provider } of keys)
    await db.mutation("providers:provision", {
      ...endpoint(provider),
      provider,
      version: 1,
      expectedRevision: 0,
      reason: "Pilot",
    });
  const url = site + "/admetos/operate/review";
  const send = async (
    keyId,
    delivery,
    payload,
    expected = 204,
    offset = 0,
    signer = keyId,
  ) => {
    const t = Math.floor(Date.now() / 1000) + offset;
    const body = JSON.stringify({
      version: 1,
      keyId,
      revision: 1,
      delivery,
      payload,
    });
    const mac = createHmac(
      "sha256",
      keys.find((k) => k.provider === signer).secret,
    )
      .update(t + "." + body)
      .digest("hex");
    const r = await fetch(url, {
      method: "POST",
      body,
      headers: {
        "content-type": "application/json",
        "admetos-signature": "t=" + t + ",v1=" + mac,
      },
    });
    await r.text();
    if (expected === null) return r.status;
    assert.equal(
      r.status,
      expected,
      delivery + " got " + r.status + " expected " + expected,
    );
  };
  const visit = {
    run: "run1",
    visit: "v1",
    responsibility: "audit",
    procedure: "review@3",
    subjectRevision,
    dispatcher: "operate",
    due,
    commitmentId: id,
    criterionId,
    planId,
    taskId,
  };
  await send("pipes", "off", visit, 404);
  configure("env", "set", "OPERATE_REVIEW_BINDINGS", JSON.stringify(keys));
  await send("pipes", "stale", visit, 401, -600);
  await send("pipes", "other", visit, 401, 0, "govern");
  await send("pipes", "injected", { ...visit, source: {} }, 403);
  if (process.argv.includes("--race-visit")) {
    const offers = [visit, { ...visit, due: due - 1000 }];
    const compete = () =>
      Promise.all(offers.map((v, i) => send("pipes", "arrival" + i, v, null)));
    const statuses = await compete();
    assert.deepEqual([...statuses].sort(), [204, 409]);
    const winner = statuses.indexOf(204);
    await dispatch();
    assert.deepEqual(await compete(), statuses);
    await dispatch();
    const { deliveries, work, hands, wakes } = await facts();
    assert.deepEqual(
      deliveries.map((d) => d.delivery),
      ["arrival" + winner],
    );
    assert.deepEqual(
      work.map((w) => w.due),
      [offers[winner].due],
    );
    assert.deepEqual(
      hands.filter((h) => h.taskId === taskId).map((h) => h._id),
      [work[0].handoffId],
    );
    assert.equal(
      wakes.filter((w) => w.taskId === taskId && w.executionAssignmentId)
        .length,
      1,
    );
    console.log(
      JSON.stringify({
        stage: "visit-race",
        statuses,
        winner,
        wakes: 1,
        replayed: true,
      }),
    );
  } else {
    await send("pipes", "visit1", visit);
    await send("pipes", "visit2", visit);
    await send("pipes", "conflict", { ...visit, procedure: "other" }, 409);
    assert.equal((await facts()).work.length, 1);
    await dispatch();
  }
  const local = { apiKey: otherWorker, taskId: second };
  const otherTask = await db.query("agentApi:getTask", local);
  await db.mutation("agentApi:acknowledgeTaskContext", {
    ...local,
    packets: otherTask.contextPackets.map(({ packetId, version }) => ({
      packetId,
      version,
    })),
  });
  await db.mutation("agentApi:claimTask", local);
  const otherRun = await db.mutation("agentApi:startRun", {
    ...local,
    title: "Context",
  });
  await db.mutation("agentApi:finishRun", {
    apiKey: otherWorker,
    runId: otherRun,
    status: "succeeded",
    summary: "Complete",
  });
  await db.mutation("agentApi:completeTask", { ...local, runId: otherRun });
  const claim = { apiKey: worker, taskId };
  const task = await db.query("agentApi:getTask", claim);
  await db.mutation("agentApi:acknowledgeTaskContext", {
    ...claim,
    packets: task.contextPackets.map(({ packetId, version }) => ({
      packetId,
      version,
    })),
  });
  await db.mutation("agentApi:claimTask", claim);
  const runId = await db.mutation("agentApi:startRun", {
    ...claim,
    title: "Review",
  });
  const hand = (await facts()).hands.find((h) => h.taskId === taskId);
  const attempt = {
    assignmentId: hand.currentAssignmentId,
    generation: hand.generation,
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
    principal: ids[1],
    commitmentRevision: 1,
    policyVersion: 0,
    expires: Date.now() + 240000,
    minor: 800,
    currency: "USD",
  };
  const grant = {
    taskId,
    serial: 1,
    mandate: "budget-v3",
    decision: { kind: "allow", permission },
  };
  await send("govern", "grant1", grant);
  await send("govern", "grant2", grant);
  const decisions = (await facts()).decisions;
  assert.equal(decisions.length, 1);
  const begin = () =>
    client().mutation("executionEffects:begin", {
      apiKey: worker,
      ...intent,
      decisionId: decisions[0]._id,
    });
  if (cancel)
    return cancelBeforeSend({ begin, client, directory, facts, restart });
  const { effect, shouldSend } = await begin();
  assert.ok(shouldSend);
  const { proof, writes, sends } = await lostAck(
    directory,
    effect,
    async () => {
      await db.mutation("executionEffects:uncertain", {
        ...attempt,
        effectId: effect._id,
        sequence: effect.sequence,
      });
      await restart();
      const row = await client().query("executionEffects:lookup", {
        workspaceId,
        actionKey: effect.actionKey,
      });
      assert.equal(row.state, "unknown");
      assert.equal((await begin()).shouldSend, false);
    },
  );
  assert.equal(writes, 1);
  assert.equal(sends, 1);
  const observe = (body) => client().mutation("executionEffects:observe", body);
  await assert.rejects(
    observe({ ...proof, sequence: proof.sequence + 1 }),
    /Stale|mismatch/i,
  );
  assert.equal((await observe(proof)).replayed, false);
  assert.equal((await observe(proof)).replayed, true);
  const saved = await facts();
  assert.deepEqual(
    saved.spend.map((x) => x.minor),
    [800],
  );
  assert.equal(saved.effects.length, 1);
  await db.mutation("agentApi:finishRun", {
    apiKey: worker,
    runId,
    status: "succeeded",
    summary: "Ready",
  });
  await db.mutation("agentApi:completeTask", { ...claim, runId });
  const state = () => owner.query("commitments:status", { id });
  assert.equal((await state()).requirements[0].blocker, "Poggle pending");
  const source = {
    ...endpoint("poggle"),
    revision: 1,
    version: 1,
    delivery: "target",
  };
  const target = await db.query("providerEvidence:target", { source, taskId });
  const reference = async (current) =>
    process.env.POGGLE_ROOT
      ? receiptFor(current, {
          oneWrite: writes === 1,
          oneReservation:
            saved.spend.length === 1 && saved.spend[0].minor === 800,
          verifiedLookup:
            proof.actionKey === effect.actionKey &&
            proof.requestDigest === effect.requestDigest,
          sameRevision: current.subjectRevision === subjectRevision,
        })
      : "fixture/1";
  const report = {
    ...target,
    expires: Date.now() + 60000,
    serial: 1,
    reference: await reference(target),
    result: "passed",
  };
  await send(
    "poggle",
    "wrongReviewer",
    { ...report, reviewerId: "pilotowner" },
    403,
  );
  for (let i = 0; i < checks.length; i++)
    await send(
      "poggle",
      "missing" + i,
      { ...report, checks: checks.filter((_, n) => n !== i) },
      422,
    );
  await send("poggle", "proof1", { ...report, checks });
  await send("poggle", "proof2", { ...report, checks });
  const status = await state();
  assert.equal(status.ready, false);
  await reviewer.mutation("commitments:review", {
    id,
    revision: 1,
    criterionId,
    subject: status.requirements[0].subject,
    verdict: "passed",
    reference: "review1",
    requestId: "review1",
  });
  const otherSubject = status.requirements[1].subject;
  await reviewer.mutation("commitments:review", {
    id,
    revision: 1,
    criterionId: "check1",
    subject: otherSubject,
    verdict: "passed",
    reference: "context",
    requestId: "review2",
  });
  const { eventId } = await owner.mutation("commitments:accept", {
    id,
    revision: 1,
    basis: (await state()).basis,
    requestId: "accept1",
  });
  await owner.mutation("commitments:observe", {
    id,
    revision: 1,
    acceptanceId: eventId,
    result: "met",
    reference: "report/1",
    requestId: "result",
  });
  assert.equal((await state()).outcome, "met");
  await send("poggle", "withdrawn", {
    ...report,
    serial: 2,
    reference: "evidence/2",
    result: "withdrawn",
  });
  const after = await state();
  assert.equal(after.acceptance, "stale");
  assert.equal(after.verification, "disputed");
  const view = () => owner.query("operations:inspect", { id, criterionId });
  const inspected = await view();
  assert.equal(inspected.canReopen, true);
  assert.equal(inspected.receipts[0].state, "settled");
  assert.equal(inspected.providers.minor, 800);
  assert.equal(inspected.proof.status, "disputed");
  const reopen = {
    id,
    criterionId,
    action: "reopen",
    reason: "Check again",
    revision: inspected.revision,
    token: inspected.token,
    requestId: "fix",
  };
  await assert.rejects(
    reviewer.mutation("operations:decide", reopen),
    /owner/i,
  );
  await owner.mutation("operations:decide", reopen);
  await assert.rejects(
    owner.mutation("operations:decide", { ...reopen, requestId: "late" }),
  );
  const updated = await state();
  assert.equal(updated.revision, 2);
  assert.equal(updated.requirements[1].verification, "passed");
  assert.equal(updated.requirements[1].subject, otherSubject);
  await send("poggle", "old", { ...report, checks }, 409);
  const fresh = await db.query("providerEvidence:target", { source, taskId });
  await send("poggle", "new", {
    ...fresh,
    checks,
    serial: 3,
    reference: await reference(fresh),
    result: "passed",
    expires: Date.now() + 60000,
  });
  await reviewer.mutation("commitments:review", {
    id,
    revision: 2,
    criterionId,
    subject: (await state()).requirements[0].subject,
    verdict: "passed",
    reference: "corrected",
    requestId: "review3",
  });
  await owner.mutation("commitments:accept", {
    id,
    revision: 2,
    basis: (await state()).basis,
    requestId: "accept2",
  });
  assert.equal((await state()).acceptance, "accepted");
  const final = await facts();
  assert.equal(final.effects.length, 1);
  assert.deepEqual(
    final.spend.map((x) => x.minor),
    [800],
  );
  console.log(
    JSON.stringify({
      stage: "review",
      verifiedByLocalPoggle: !!process.env.POGGLE_ROOT,
      corrected: 1,
      preserved: 1,
      acceptedRevision: 2,
      signedProviders: 3,
      visits: 1,
      decisions: 1,
      sends,
      writes,
      reservedMinor: saved.spend[0].minor,
      recovery: "lookup",
      outcome: "met",
      afterWithdrawal: after.acceptance,
    }),
  );
}
