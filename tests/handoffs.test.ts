import { describe, expect, it } from "vitest";
import { api, internal } from "../convex/_generated/api";
import {
  capacityFixture,
  acknowledgePlanTask,
  BACKEND_KEY,
  PLANNER_KEY,
} from "./support/dispatch";

async function visit() {
  const { t, plan, backendId, qaId } = await capacityFixture();
  const a = await plan("one");
  const workspaceId = (await t.run((ctx) => ctx.db.get(a.planId)))!.workspaceId;
  const origin = {
    workspaceId,
    installation: "pipes_one",
    run: "run_1",
    visit: "visit_1",
    responsibility: "check",
    planId: a.planId,
    taskId: a.taskId,
    content: "verify original",
    transportId: "first",
  };
  const request = (change: Partial<typeof origin> = {}) =>
    t.mutation(internal.executionHandoffs.request, { ...origin, ...change });
  const retry = (key: string) =>
    t.mutation(api.agentApi.dispatchExecutionWave, {
      planId: a.planId,
      apiKey: PLANNER_KEY,
      idempotencyKey: key,
    });
  return { t, plan, a, backendId, qaId, request, retry, origin };
}
describe("handoff identity", () => {
  it("returns the current attempt for the same visit across transport IDs and rejects changed content", async () => {
    const { t, a, request } = await visit();
    const requests = await Promise.all([
      request(),
      request({ transportId: "redelivery" }),
    ]);
    expect(requests[0].handoff._id).toBe(requests[1].handoff._id);
    expect(requests.filter((r) => r.replayed)).toHaveLength(1);
    await a.dispatch();
    const current = await request({ transportId: "third" });
    expect(current.handoff).toMatchObject({
      generation: 1,
      dispatcher: "operate",
      currentAssignmentId: expect.any(String),
    });
    await expect(request({ content: "changed" })).rejects.toThrow(/conflict/i);
    expect(
      await t.run((ctx) => ctx.db.query("executionHandoffs").collect()),
    ).toHaveLength(1);
  });
  it("separates repeat visits and binds only one occurrence to each task", async () => {
    const { request, plan } = await visit();
    const other = await plan("other");
    const first = await request();
    const second = await request({
      visit: "visit_2",
      planId: other.planId,
      taskId: other.taskId,
    });
    expect(first.handoff._id).not.toBe(second.handoff._id);
    await expect(request({ visit: "visit_3" })).rejects.toThrow(
      /already bound/i,
    );
    await expect(
      request({ visit: "visit_4", taskId: other.taskId }),
    ).rejects.toThrow(/not in the plan/i);
  });
  it("uses one standalone handoff through release and a fresh wave", async () => {
    const { a, t, retry } = await visit();
    await a.dispatch();
    await t.mutation(api.agentApi.releaseTask, {
      apiKey: BACKEND_KEY,
      taskId: a.taskId,
    });
    await retry("second");
    const attempts = await t.run((ctx) =>
      ctx.db.query("executionAssignments").collect(),
    );
    expect(attempts.map((a) => a.generation)).toEqual([1, 2]);
    expect(attempts[0].handoffId).toBe(attempts[1].handoffId);
    const handoff = await t.run((ctx) =>
      ctx.db.query("executionHandoffs").unique(),
    );
    expect(handoff).toMatchObject({
      generation: 2,
      currentAssignmentId: attempts[1]._id,
    });
    const inbox = await t.query(api.agentApi.listWakeInboxPage, {
      apiKey: BACKEND_KEY,
    });
    expect(inbox.deliveries.map((d) => d.payload.generation)).toEqual([1, 2]);
  });
});
const fx = internal.executionEffects;
async function working() {
  const f = await visit();
  const { t, a, request } = f;
  await request();
  await a.dispatch();
  const claim = { apiKey: BACKEND_KEY, taskId: a.taskId };
  await acknowledgePlanTask(t, BACKEND_KEY, a.taskId);
  await t.mutation(api.agentApi.claimTask, claim);
  const runId = await t.mutation(api.agentApi.startRun, {
    ...claim,
    title: "Deliver review",
  });
  const { handoff } = await request();
  const fence = {
    generation: handoff.generation,
    assignmentId: handoff.currentAssignmentId!,
  };
  const args = {
    ...fence,
    apiKey: BACKEND_KEY,
    action: "publish",
    receiver: "fixture",
    content: "approved review",
    revision: 0,
  };
  const begin = (
    patch: Partial<typeof args> & { retryAbsentSequence?: number } = {},
  ) => t.mutation(fx.begin, { ...args, ...patch });
  return { ...f, claim, runId, fence, begin, handoff };
}

describe("receipt reconciliation", () => {
  it("keeps a point lookup miss on hold until the receiver invalidates the original send", async () => {
    const { t, begin, fence, a } = await working();
    const { effect } = await begin();
    const { workspaceId, receiver, actionKey, requestDigest, sequence } =
      effect;
    const source = {
      workspaceId,
      receiver,
      actionKey,
      requestDigest,
      sequence,
    };
    await t.mutation(fx.uncertain, {
      ...fence,
      effectId: effect._id,
      sequence,
    });
    const miss = { ...source, verdict: "absent" as const, reference: "miss" };
    await expect(t.mutation(fx.observe, miss)).rejects.toThrow(/invalidation/i);
    await expect(
      t.mutation(fx.observe, { ...miss, invalidatedSequence: 2 }),
    ).rejects.toThrow(/invalidation/i);
    expect((await begin({ retryAbsentSequence: sequence })).shouldSend).toBe(
      false,
    );
    expect((await t.run((ctx) => ctx.db.get(a.taskId)))?.executionHoldId).toBe(
      effect._id,
    );
    await t.mutation(fx.observe, {
      ...source,
      verdict: "confirmed",
      reference: "late-original",
    });
    expect((await begin()).shouldSend).toBe(false);
    expect(
      (await t.run((ctx) => ctx.db.get(a.taskId)))?.executionHoldId,
    ).toBeUndefined();
  });
  it.each(["before", "after"])(
    "loses a reply %s the receiver acts and settles once",
    async (when) => {
      const { t, begin, fence, a, claim } = await working();
      const requests = await Promise.all([begin(), begin()]);
      expect(requests.filter((r) => r.shouldSend)).toHaveLength(1);
      const { effect } = requests[0];
      const receiver = new Map<string, string>();
      let calls = 0;
      function apply(key: string) {
        calls++;
        receiver.set(key, "receipt-one");
      }
      if (when === "after") apply(effect.actionKey);
      const lookup = {
        workspaceId: effect.workspaceId,
        actionKey: effect.actionKey,
      };
      const source = {
        ...lookup,
        receiver: effect.receiver,
        requestDigest: effect.requestDigest,
        sequence: 1,
      };
      const interrupted = { ...fence, effectId: effect._id, sequence: 1 };
      await t.mutation(fx.uncertain, interrupted);
      await t.mutation(fx.uncertain, interrupted);
      expect((await begin()).shouldSend).toBe(false);
      await expect(begin({ content: "changed" })).rejects.toThrow(/conflict/i);
      expect((await t.query(fx.lookup, lookup))?.state).toBe("unknown");
      await expect(
        t.mutation(api.agentApi.completeTask, claim),
      ).rejects.toThrow(/unresolved/i);
      await expect(t.mutation(api.agentApi.deleteTask, claim)).rejects.toThrow(
        /unresolved/i,
      );
      await expect(
        t.mutation(fx.observe, {
          ...source,
          receiver: "other",
          reference: "fake",
          verdict: "confirmed",
        }),
      ).rejects.toThrow(/mismatch/i);
      if (!receiver.has(effect.actionKey)) {
        await t.mutation(fx.observe, {
          ...source,
          reference: "not-applied-and-invalidated",
          invalidatedSequence: source.sequence,
          verdict: "absent",
        });
        expect((await begin()).shouldSend).toBe(false);
        const retry = await begin({ retryAbsentSequence: 1 });
        expect(retry.shouldSend).toBe(true);
        expect(retry.effect.actionKey).toBe(effect.actionKey);
        expect((await begin({ retryAbsentSequence: 1 })).shouldSend).toBe(
          false,
        );
        apply(retry.effect.actionKey);
        await expect(t.mutation(fx.uncertain, interrupted)).rejects.toThrow(
          /stale/i,
        );
        source.sequence = retry.effect.sequence;
      }
      const receipt = {
        ...source,
        reference: receiver.get(effect.actionKey)!,
        verdict: "confirmed" as const,
      };
      await t.mutation(fx.observe, receipt);
      expect(await t.mutation(fx.observe, receipt)).toMatchObject({
        state: "settled",
        replayed: true,
      });
      expect(calls).toBe(1);
      expect((await begin()).shouldSend).toBe(false);
      const history = await t.run((ctx) =>
        ctx.db.query("executionEffectEvents").collect(),
      );
      if (when === "before")
        expect(
          history.find((e) => e.event === "absent")?.invalidatedSequence,
        ).toBe(1);
      expect(history.map((e) => e.event)).toEqual([
        "intended",
        "unknown",
        ...(when === "before" ? ["absent", "intended"] : []),
        "confirmed",
        "settled",
      ]);
      expect(
        (await t.run((ctx) => ctx.db.get(a.taskId)))?.executionHoldId,
      ).toBeUndefined();
    },
  );

  it("holds an abandoned attempt until proof arrives and fences the old worker", async () => {
    const { t, a, begin, claim, retry, fence } = await working();
    const { effect } = await begin();
    await t.mutation(api.agentApi.releaseTask, claim);
    await expect(retry("blocked")).rejects.toThrow(/awaiting_receipt/i);
    await expect(t.mutation(api.agentApi.claimTask, claim)).rejects.toThrow(
      /unresolved/i,
    );
    const { workspaceId, receiver, requestDigest, sequence, actionKey } =
      effect;
    await t.mutation(fx.observe, {
      workspaceId,
      receiver,
      requestDigest,
      sequence,
      actionKey,
      verdict: "confirmed",
      reference: "old-verified",
    });
    await retry("new");
    await expect(begin()).rejects.toThrow(/stale/i);
    await expect(
      t.mutation(fx.uncertain, { ...fence, effectId: effect._id, sequence }),
    ).rejects.toThrow(/stale/i);
    expect((await t.query(fx.lookup, { workspaceId, actionKey }))?.state).toBe(
      "settled",
    );
    expect((await a.preview()).recommendations).toHaveLength(0);
  });
  it("rechecks authority before creating any intent", async () => {
    const { t, begin, backendId } = await working();
    await expect(begin({ revision: 90 })).rejects.toThrow(/authority/i);
    await t.run((ctx) =>
      ctx.db.patch(backendId, { stopRequestedAt: Date.now() }),
    );
    await expect(begin()).rejects.toThrow(/stopped/i);
    expect(
      await t.run((ctx) => ctx.db.query("executionEffects").collect()),
    ).toHaveLength(0);
  });
});
const recovery = internal.executionRecovery;
describe("restartable recovery", () => {
  it.each(["pending", "cancelled"])(
    "prevents late worker completion and deletion during %s recovery",
    async (phase) => {
      const { t, claim, handoff } = await working();
      const workspaceId = handoff.workspaceId;
      await t.mutation(recovery.request, {
        workspaceId,
        handoffId: handoff._id,
        generation: handoff.generation,
        requestId: "stop",
        decision: "cancel",
      });
      if (phase === "cancelled")
        await t.mutation(recovery.sweep, { workspaceId });
      await expect(
        t.mutation(api.agentApi.completeTask, claim),
      ).rejects.toThrow(/held/i);
      await expect(t.mutation(api.agentApi.deleteTask, claim)).rejects.toThrow(
        /held/i,
      );
      expect(
        (await t.run((ctx) => ctx.db.get(claim.taskId)))?.executionRecovery,
      ).toBe(phase);
    },
  );
  it("rejects a directive targeting a finished attempt before holding the task", async () => {
    const { t, claim, handoff } = await working();
    await t.mutation(api.agentApi.releaseTask, claim);
    await expect(
      t.mutation(recovery.request, {
        workspaceId: handoff.workspaceId,
        handoffId: handoff._id,
        generation: handoff.generation,
        requestId: "late",
        decision: "cancel",
      }),
    ).rejects.toThrow(/stale/i);
    expect(
      (await t.run((ctx) => ctx.db.get(claim.taskId)))?.executionRecovery,
    ).toBeUndefined();
  });
  it("resumes a lost lookup after cancellation without sending again", async () => {
    const { t, handoff, begin, retry, claim, runId } = await working();
    const { effect } = await begin();
    const workspaceId = handoff.workspaceId;
    const request = {
      handoffId: handoff._id,
      workspaceId,
      generation: handoff.generation,
      requestId: "cancel-1",
      decision: "cancel" as const,
    };
    await t.mutation(recovery.request, request);
    await t.run((ctx) => ctx.db.patch(effect._id, { nextCheckAt: 1 }));
    const first = await t.mutation(recovery.sweep, { workspaceId });
    expect(first.outcomes.map((o) => o.reason)).toEqual(["cancel"]);
    expect(first.lookups).toHaveLength(1);
    expect(
      (await t.query(fx.lookup, { workspaceId, actionKey: effect.actionKey }))
        ?.state,
    ).toBe("unknown");
    expect((await t.run((ctx) => ctx.db.get(runId)))?.status).toBe("abandoned");
    expect((await t.mutation(recovery.request, request)).replayed).toBe(true);
    expect(await t.mutation(recovery.sweep, { workspaceId })).toEqual({
      outcomes: [],
      lookups: [],
    });
    // Discard the first lookup and resume from durable state after the next deadline.
    await t.run((ctx) => ctx.db.patch(effect._id, { nextCheckAt: 1 }));
    const restarted = await t.mutation(recovery.sweep, { workspaceId });
    expect(restarted.lookups).toEqual(first.lookups);
    await t.mutation(fx.observe, {
      ...restarted.lookups[0],
      reference: "receipt",
      verdict: "confirmed",
    });
    expect(await t.mutation(recovery.sweep, { workspaceId })).toEqual({
      outcomes: [],
      lookups: [],
    });
    await expect(retry("cancelled")).rejects.toThrow(/recovery_cancelled/i);
    await expect(t.mutation(api.agentApi.claimTask, claim)).rejects.toThrow(
      /held/i,
    );
    expect(
      (
        await t.run((ctx) => ctx.db.query("executionEffectEvents").collect())
      ).map((e) => e.event),
    ).toEqual(["intended", "unknown", "confirmed", "settled"]);
  });
  it("requires fresh dispatch to the designated replacement under current eligibility", async () => {
    const { t, handoff, retry, claim, qaId, begin, request } = await working();
    const workspaceId = handoff.workspaceId;
    const change = {
      workspaceId,
      handoffId: handoff._id,
      generation: 1,
      decision: "reassign" as const,
      to: qaId,
      requestId: "change",
    };
    await expect(t.mutation(recovery.request, change)).rejects.toThrow(
      /ineligible/i,
    );
    await t.run((ctx) => ctx.db.patch(qaId, { capabilities: ["typescript"] }));
    await t.mutation(recovery.request, change);
    await expect(begin()).rejects.toThrow(/held/i);
    await expect(retry("early")).rejects.toThrow(/recovery_pending/i);
    const result = await t.mutation(recovery.sweep, { workspaceId });
    expect(result.outcomes[0].reason).toBe("reassign");
    await expect(t.mutation(api.agentApi.claimTask, claim)).rejects.toThrow(
      /held/i,
    );
    await t.run((ctx) => ctx.db.patch(qaId, { status: "paused" }));
    await expect(retry("paused")).rejects.toThrow(/no tasks/i);
    await t.run((ctx) => ctx.db.patch(qaId, { status: "active" }));
    const wave = await retry("redirect");
    expect(wave.assignments[0].agentId).toBe(qaId);
    await expect(t.mutation(api.agentApi.completeTask, claim)).rejects.toThrow(
      /another worker/i,
    );
    await expect(t.mutation(api.agentApi.deleteTask, claim)).rejects.toThrow(
      /another worker/i,
    );
    expect((await request()).handoff.generation).toBe(2);
    await expect(
      t.mutation(recovery.request, { ...change, requestId: "late" }),
    ).rejects.toThrow(/stale/i);
    await expect(begin()).rejects.toThrow(/stale/i);
  });
  it("checks the heartbeat again and times out just once", async () => {
    const { t, handoff, runId, fence, retry } = await working();
    const workspaceId = handoff.workspaceId;
    await t.run((ctx) => ctx.db.patch(handoff._id, { nextReviewAt: 1 }));
    expect(
      (await t.mutation(recovery.sweep, { workspaceId })).outcomes[0].reason,
    ).toBe("renewed");
    await t.run(async (ctx) => {
      await ctx.db.patch(handoff._id, { nextReviewAt: 1 });
      await ctx.db.patch(fence.assignmentId, {
        lastHeartbeatAt: Date.now() - 31 * 60_000,
      });
    });
    expect(
      (await t.mutation(recovery.sweep, { workspaceId })).outcomes[0].reason,
    ).toBe("timeout");
    expect(
      (await t.mutation(recovery.sweep, { workspaceId })).outcomes,
    ).toHaveLength(0);
    expect((await t.run((ctx) => ctx.db.get(runId)))?.status).toBe("abandoned");
    await retry("timed-out");
    expect((await t.run((ctx) => ctx.db.get(handoff._id)))?.generation).toBe(2);
  });
  it("finds indexed due work behind 1,001 future visits and respects the batch limit", async () => {
    const { t, plan } = await capacityFixture(3);
    const a = await plan("first");
    const b = await plan("second");
    await a.dispatch();
    await b.dispatch();
    const [x, y] = await t.run((ctx) =>
      ctx.db.query("executionHandoffs").collect(),
    );
    await t.run(async (ctx) => {
      await ctx.db.patch(x._id, { nextReviewAt: 1 });
      await ctx.db.patch(y._id, { nextReviewAt: 2 });
      const { _id, _creationTime, ...fields } = x;
      for (let i = 0; i < 1001; i++)
        await ctx.db.insert("executionHandoffs", {
          ...fields,
          key: "future" + i,
          nextReviewAt: Date.now() + 60_000,
        });
    });
    const pass = () =>
      t.mutation(recovery.sweep, { workspaceId: x.workspaceId, limit: 1 });
    expect((await pass()).outcomes.map((o) => o.handoffId)).toEqual([x._id]);
    expect((await pass()).outcomes.map((o) => o.handoffId)).toEqual([y._id]);
    expect((await pass()).outcomes).toHaveLength(0);
  });
});
