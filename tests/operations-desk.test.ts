import { it, expect, describe } from "vitest";
import { api, internal } from "../convex/_generated/api";
import { pilot, fixture } from "./support/commitments";
import { BACKEND_KEY, acknowledgePlanTask } from "./support/dispatch";
const op = api.operations;
const page = (
  f: Awaited<ReturnType<typeof pilot>>,
  cursor: string | null = null,
) => f.owner.query(op.desk, { spaceId: f.spaceId, cursor, minute: 0 });
describe("desk on the existing Home", () => {
  it("shows authorized task links and moves from independent review to acceptance and results", async () => {
    const f = await pilot();
    await f.complete();
    const initial = (await page(f))!.items[0];
    expect(initial).toMatchObject({
      id: f.id,
      decision: "Review evidence",
      taskId: f.taskId,
      measureBy: null,
    });
    await f.review();
    expect((await page(f))!.items[0].decision).toBe("Accept work");
    await f.accept();
    const accepted = (await page(f))!.items[0];
    expect(accepted.decision).toBeNull();
    expect(accepted.measureBy).toBeGreaterThan(Date.now());
  });
  it("never exposes private data across a revoked membership or suspended workspace", async () => {
    const f = await pilot();
    const read = () =>
      f.reviewer.query(op.desk, {
        spaceId: f.spaceId,
        cursor: null,
        minute: 0,
      });
    expect((await read())!.items.length).toBe(1);
    await f.t.run((ctx) => ctx.db.patch(f.spaceId, { private: true }));
    expect(await read()).toBeNull();
    expect(
      await f.reviewer.query(op.capacity, { spaceId: f.spaceId, minute: 0 }),
    ).toBeNull();
    await f.t.run((ctx) =>
      ctx.db.patch(f.workspaceId, { suspendedAt: Date.now() }),
    );
    expect(await page(f)).toBeNull();
  });
  it("pages within one space without losing work", async () => {
    const f = await pilot();
    for (let n = 0; n < 5; n++) {
      const w = await f.plan("page" + n);
      const r = { ...f.terms.requirements[0], taskId: w.taskId };
      await f.owner.mutation(api.commitments.create, {
        requestId: "page" + n,
        source: { kind: "task", id: w.taskId },
        terms: { ...f.terms, requirements: [r] },
      });
    }
    const one = (await page(f))!;
    expect(one.next).toBeTruthy();
    const two = (await page(f, one.next))!;
    expect(two.next).toBeNull();
    expect(new Set([...one.items, ...two.items].map((x) => x.id)).size).toBe(6);
  });
  it("counts a reservation once and does not reveal other task titles", async () => {
    const f = await pilot();
    const read = () =>
      f.owner.query(op.capacity, { spaceId: f.spaceId, minute: 0 });
    const initial = (await read())!;
    await f.dispatch();
    const pending = (await read())!;
    expect(pending.available).toBe(initial.available - 1);
    expect(pending.reserved).toBe(1);
    expect(JSON.stringify(pending)).not.toContain("export");
  });
  it("round trips removable blocks without altering custom widths or other people", async () => {
    const f = await fixture();
    const ids = ["deskDecisions", "deskRisk", "deskCapacity", "deskResults"];
    const persist = (homeWidgets: string[]) =>
      f.owner.mutation(api.userSettings.setHomeWidgets, {
        homeWidgets,
        spans: { today: 2, deskRisk: 3 },
        rows: { deskCapacity: 4 },
      });
    const order = ["today", ...ids, "custom:mine"];
    await persist(order);
    for (const id of ids) {
      const without = order.filter((i) => i !== id);
      await persist(without);
      expect(
        (await f.owner.query(api.userSettings.current, {}))!.homeWidgets,
      ).toEqual(without);
      await persist(order);
      expect(await f.owner.query(api.userSettings.current, {})).toMatchObject({
        homeWidgets: order,
        homeWidgetSpans: { today: 2, deskRisk: 3 },
        homeWidgetRows: { deskCapacity: 4 },
      });
    }
    expect(await f.reviewer.query(api.userSettings.current, {})).toBeNull();
  });
});
describe("exception grouping and attention", () => {
  it("groups a shared cause, suppresses repeat acknowledgments and reopens on a material change", async () => {
    const f = await pilot(2);
    await f.complete();
    for (const i of [0, 1])
      await f.reviewer.mutation(api.commitments.review, {
        ...(await f.reviewArgs(i)),
        verdict: "failed",
      });
    const item = (await page(f))!.items[0];
    expect(item.issues).toHaveLength(1);
    const issue = item.issues[0];
    expect(issue).toMatchObject({
      cause: "evidence",
      count: 2,
      severity: "high",
      status: "open",
    });
    const command = {
      id: f.id,
      revision: 1,
      key: issue.key,
      token: issue.token,
      requestId: "see",
      action: "acknowledge" as const,
    };
    const before = await f.status();
    await f.owner.mutation(op.attention, command);
    expect((await f.owner.mutation(op.attention, command)).replayed).toBe(true);
    expect((await page(f))!.items[0].issues[0].status).toBe("acknowledged");
    expect(await f.status()).toEqual(before);
    await f.reviewer.mutation(api.commitments.review, {
      ...(await f.reviewArgs()),
      verdict: "failed",
      requestId: "same",
    });
    expect((await page(f))!.items[0].issues[0].status).toBe("acknowledged");
    await f.t.run((ctx) => ctx.db.patch(f.taskId, { title: "Changed work" }));
    expect((await page(f))!.items[0].issues[0].status).toBe("open");
    await expect(
      f.owner.mutation(op.attention, { ...command, requestId: "old" }),
    ).rejects.toThrow(/stale/i);
  });
  it("keeps a stop visible and prevents a nonowner or disabled writer from acting", async () => {
    const f = await pilot();
    await f.complete();
    await f.review();
    await f.reviewer.mutation(api.commitments.review, {
      ...(await f.reviewArgs()),
      verdict: "failed",
      requestId: "no",
    });
    const issue = (await page(f))!.items[0].issues[0];
    expect(issue.severity).toBe("stop");
    const args = {
      id: f.id,
      revision: 1,
      key: issue.key,
      token: issue.token,
      requestId: "pause",
      action: "snooze" as const,
    };
    await expect(f.owner.mutation(op.attention, args)).rejects.toThrow(/stop/i);
    await expect(f.reviewer.mutation(op.attention, args)).rejects.toThrow(
      /owner/i,
    );
    await f.owner.mutation(api.commitments.setEnabled, {
      workspaceId: f.workspaceId,
      enabled: false,
    });
    await expect(f.owner.mutation(op.attention, args)).rejects.toThrow(
      /disabled/i,
    );
    expect((await f.status()).ready).toBe(false);
  });
  it("snoozing cannot change the verdict, accept work or carry into another revision", async () => {
    const f = await pilot();
    await f.complete();
    await f.reviewer.mutation(api.commitments.review, {
      ...(await f.reviewArgs()),
      verdict: "failed",
    });
    const issue = (await page(f))!.items[0].issues[0];
    const args = {
      id: f.id,
      revision: 1,
      key: issue.key,
      token: issue.token,
      requestId: "pause",
      action: "snooze" as const,
    };
    await f.owner.mutation(op.attention, args);
    expect((await page(f))!.items[0].issues[0].status).toBe("snoozed");
    await expect(
      f.owner.mutation(api.commitments.accept, await f.acceptArgs()),
    ).rejects.toThrow();
    await f.owner.mutation(api.commitments.amend, {
      id: f.id,
      revision: 1,
      reason: "Change",
      requestId: "edit",
      terms: { ...f.terms, objective: "Changed" },
    });
    const fresh = (await page(f))!.items[0].issues[0];
    expect(fresh.status).toBe("open");
    expect(fresh.key).not.toBe(issue.key);
    expect((await f.status()).verification).toBe("failed");
  });
});
type F = Awaited<ReturnType<typeof pilot>>;
async function details(f: F, i = 0) {
  return (await f.owner.query(op.inspect, {
    id: f.id,
    criterionId: "check" + i,
  }))!;
}
async function action(
  f: F,
  kind: "cancel" | "challenge" | "reopen" | "reassign",
) {
  const d = await details(f);
  return {
    id: f.id,
    criterionId: "check0",
    revision: d.revision,
    token: d.token,
    action: kind,
    requestId: "try" + kind,
    reason: "Documented correction",
  };
}
describe("operator recovery", () => {
  it("opens an evidence dispute, invalidates acceptance and renews only one review", async () => {
    const f = await pilot(2);
    await f.complete();
    await f.review();
    await f.review(1);
    await f.accept();
    const command = await action(f, "challenge");
    const before = await f.status();
    await f.owner.mutation(op.decide, command);
    expect(await f.status()).toMatchObject({
      verification: "disputed",
      acceptance: "stale",
    });
    expect((await f.owner.mutation(op.decide, command)).replayed).toBe(true);
    await expect(
      f.reviewer.mutation(api.commitments.review, {
        ...(await f.reviewArgs()),
        requestId: "clear",
      }),
    ).rejects.toThrow(/reopen/i);
    const reset = await action(f, "reopen");
    await expect(f.reviewer.mutation(op.decide, reset)).rejects.toThrow(
      /owner/i,
    );
    await f.owner.mutation(op.decide, reset);
    expect((await f.owner.mutation(op.decide, reset)).replayed).toBe(true);
    const after = await f.status();
    expect(after.revision).toBe(2);
    expect(after.requirements.map((r) => r.verification)).toEqual([
      "stale",
      "passed",
    ]);
    expect(after.requirements[1].subject).toBe(before.requirements[1].subject);
    await f.review();
    await f.accept();
    expect((await f.status()).acceptance).toBe("accepted");
    expect((await details(f)).history.map((x) => x.action)).toEqual([
      "reopen",
      "challenge",
    ]);
  });
  it("refuses a stale form or an unrelated reviewer action", async () => {
    const f = await pilot(2);
    await f.complete();
    await f.review();
    const cmd = await action(f, "challenge");
    await f.review(1);
    await expect(f.owner.mutation(op.decide, cmd)).rejects.toThrow(/stale/i);
    await f.t.run((ctx) => ctx.db.patch(f.spaceId, { private: true }));
    expect(
      await f.reviewer.query(op.inspect, { id: f.id, criterionId: "check0" }),
    ).toBeNull();
    await expect(f.reviewer.mutation(op.decide, cmd)).rejects.toThrow();
  });
  it("reassigns one attempt to a compatible worker without dispatching or disturbing other commitments", async () => {
    const f = await pilot();
    await f.dispatch();
    const cmd = await action(f, "reassign");
    await expect(
      f.owner.mutation(op.decide, { ...cmd, to: f.qaId }),
    ).rejects.toThrow(/replacement/i);
    await f.t.run((ctx) =>
      ctx.db.patch(f.qaId, { capabilities: ["typescript"] }),
    );
    const fresh = { ...(await action(f, "reassign")), to: f.qaId };
    expect((await details(f)).targets.map((a) => a.id)).toContain(f.qaId);
    await expect(f.reviewer.mutation(op.decide, fresh)).rejects.toThrow(
      /owner/i,
    );
    await f.owner.mutation(op.decide, fresh);
    expect((await f.owner.mutation(op.decide, fresh)).replayed).toBe(true);
    expect(await f.t.run((ctx) => ctx.db.get(f.taskId))).toMatchObject({
      executionRecovery: "queued",
      executionTargetId: f.qaId,
    });
    expect(
      await f.t.run((ctx) => ctx.db.query("executionAssignments").collect()),
    ).toHaveLength(1);
    expect((await details(f)).active).toBe(false);
  });
  it("keeps unresolved receipts inspectable after cancellation with no second send", async () => {
    const f = await pilot();
    await f.dispatch();
    const claim = { apiKey: BACKEND_KEY, taskId: f.taskId };
    await acknowledgePlanTask(f.t, BACKEND_KEY, f.taskId);
    await f.t.mutation(api.agentApi.claimTask, claim);
    await f.t.mutation(api.agentApi.startRun, { ...claim, title: "Review" });
    const handoff = (await f.t.run((ctx) =>
      ctx.db.query("executionHandoffs").unique(),
    ))!;
    const fence = {
      generation: handoff.generation,
      assignmentId: handoff.currentAssignmentId!,
    };
    const fx = internal.executionEffects;
    const { effect } = await f.t.mutation(fx.begin, {
      ...fence,
      apiKey: BACKEND_KEY,
      action: "publish",
      receiver: "fixture",
      content: "approved review",
      revision: 0,
    });
    const old = await action(f, "cancel");
    await f.t.mutation(fx.uncertain, {
      ...fence,
      effectId: effect._id,
      sequence: effect.sequence,
    });
    await expect(f.owner.mutation(op.decide, old)).rejects.toThrow(/stale/i);
    await f.owner.mutation(op.decide, await action(f, "cancel"));
    const d = await details(f);
    expect(d.receipts).toMatchObject([{ state: "unknown", sequence: 1 }]);
    expect(JSON.stringify(d)).not.toContain(effect.actionKey);
    expect(d.remaining).toContain("receipt pending");
    // A busy history must not push either unresolved state off the first page.
    await f.t.run(async (ctx) => {
      const { _id, _creationTime, ...entry } = (await ctx.db.get(effect._id))!;
      for (let i = 0; i < 12; i++) {
        await ctx.db.insert("executionEffects", {
          ...entry,
          actionKey: "history-" + i,
          state: i === 0 ? "awaiting" : "settled",
        });
      }
    });
    const busy = await details(f);
    expect(busy.receiptsMore).toBe(true);
    expect(busy.receipts).toHaveLength(8);
    expect(busy.receipts.slice(0, 2).map((r) => r.state)).toEqual([
      "unknown",
      "awaiting",
    ]);
    expect((await page(f))!.items[0].issues[0].severity).toBe("stop");
    expect(
      (await f.t.run((ctx) => ctx.db.get(f.taskId)))!.executionRecovery,
    ).toBe("cancelled");
    expect((await f.status()).ready).toBe(false);
    await expect(
      f.t.mutation(api.agentApi.completeTask, claim),
    ).rejects.toThrow();
  });
});

it("runs an independent review to a measured outcome without any connected provider", async () => {
  const f = await pilot();
  await f.dispatch();
  await acknowledgePlanTask(f.t, BACKEND_KEY, f.taskId);
  const claim = { apiKey: BACKEND_KEY, taskId: f.taskId };
  await f.t.mutation(api.agentApi.claimTask, claim);
  const runId = await f.t.mutation(api.agentApi.startRun, {
    ...claim,
    title: "Export",
  });
  await f.t.mutation(api.agentApi.finishRun, {
    apiKey: BACKEND_KEY,
    runId,
    status: "succeeded",
    summary: "Export ready",
  });
  await f.t.mutation(api.agentApi.completeTask, { ...claim, runId });
  expect((await details(f)).canAccept).toBe(false);
  expect(
    (await f.reviewer.query(op.inspect, { id: f.id, criterionId: "check0" }))
      ?.canReview,
  ).toBe(true);
  await f.review();
  expect((await details(f)).canAccept).toBe(true);
  const accepted = await f.accept();
  await f.owner.mutation(op.decide, await action(f, "challenge"));
  expect((await details(f)).canObserve).toBe(false);
  await f.owner.mutation(op.decide, await action(f, "reopen"));
  const observation = {
    id: f.id,
    revision: 2,
    acceptanceId: accepted.eventId,
    result: "met" as const,
    reference: "Matched the export",
    requestId: "outcome",
  };
  await expect(
    f.owner.mutation(api.commitments.observe, observation),
  ).rejects.toThrow();
  await f.review();
  const current = await f.accept();
  expect((await details(f)).canObserve).toBe(true);
  await f.owner.mutation(api.commitments.observe, {
    ...observation,
    acceptanceId: current.eventId,
  });
  expect((await page(f))!.items[0]).toMatchObject({
    revision: 2,
    outcome: "met",
  });
  expect((await details(f)).remaining).toEqual([]);
  expect(
    await f.t.run((ctx) => ctx.db.query("admetosOutbox").collect()),
  ).toEqual([]);
});

function permutations(input: string[]): string[][] {
  return !input.length
    ? [[]]
    : input.flatMap((x) =>
        permutations(input.filter((y) => y !== x)).map((others) => [
          x,
          ...others,
        ]),
      );
}
it("keeps review, acceptance and the other criterion coherent across all 24 operator orderings", async () => {
  const traces = [];
  for (const order of permutations([
    "challenge",
    "reopen",
    "review",
    "accept",
  ])) {
    const f = await pilot(2);
    await f.complete();
    await f.review();
    await f.review(1);
    await f.accept();
    const untouched = (await f.status()).requirements[1].subject;
    let check = "passed",
      accepted = true,
      revision = 1;
    for (const step of order) {
      const d = await details(f);
      if (step === "challenge" || step === "reopen") {
        const permitted =
          step === "challenge" ? check === "passed" : check !== "stale";
        const result = f.owner.mutation(op.decide, await action(f, step));
        if (!permitted) await expect(result).rejects.toThrow(/current review/i);
        else {
          await result;
          accepted = false;
          if (step === "reopen") {
            check = "stale";
            revision++;
          } else check = "disputed";
        }
      } else if (step === "review") {
        const r = await f.reviewer.query(op.inspect, {
          id: f.id,
          criterionId: "check0",
        });
        expect(r?.canReview).toBe(check === "stale");
        if (r?.canReview) {
          await f.review();
          check = "passed";
        }
      } else {
        expect(d.canAccept).toBe(check === "passed" && !accepted);
        if (d.canAccept) {
          await f.accept();
          accepted = true;
        }
      }
      const s = await f.status();
      expect(s).toMatchObject({
        revision,
        verification: check,
        acceptance: accepted ? "accepted" : "stale",
      });
      expect(s.requirements[1]).toMatchObject({
        subject: untouched,
        verification: "passed",
      });
      const info = await details(f);
      traces.push({
        step,
        revision,
        verification: s.verification,
        acceptance: s.acceptance,
        reopen: info.canReopen,
        challenge: info.canChallenge,
        accept: info.canAccept,
        observe: info.canObserve,
      });
    }
  }
  expect(traces).toHaveLength(96);
  if (process.env.OPERATE_SIMULATION === "1")
    console.log("OPERATE_TRACES", JSON.stringify(traces));
}, 30000);
