import { describe, expect, it, vi } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Doc } from "../convex/_generated/dataModel";
import {
  setup,
  planArgs,
  acknowledgePlanTask,
  approvePlan,
  capacityFixture,
  PLANNER_KEY,
  BACKEND_KEY,
  QA_KEY,
} from "./support/dispatch";

// Wake pings resolve their host at delivery and refuse private addresses;
// keep that offline by answering every lookup with a public address.
vi.mock("node:dns/promises", () => ({
  lookup: async () => [{ address: "93.184.216.34", family: 4 }],
}));

describe("workspace capacity", () => {
  it("keeps one active run when an old wake is replayed after 20 newer runs", async () => {
    const { t, plan, backendId } = await capacityFixture();
    const a = await plan("wake-recovery");
    await a.dispatch();
    const apiKey = BACKEND_KEY;
    const inbox = await t.query(api.agentApi.listWakeInboxPage, { apiKey });
    const wake = inbox.deliveries.find((d) => d.type === "task.ready");
    expect(wake?.taskId).toBe(a.taskId);
    const receipt = { apiKey, deliveryId: wake!.deliveryId };
    const first = await t.mutation(
      api.agentApi.acknowledgeWakeDelivery,
      receipt,
    );
    expect(first.firstAcknowledgment).toBe(true);
    await acknowledgePlanTask(t, apiKey, a.taskId);
    const claim = { apiKey, taskId: a.taskId };
    await t.mutation(api.agentApi.claimTask, claim);
    const start = { ...claim, title: "Process recovered task" };
    const runId = await t.mutation(api.agentApi.startRun, start);
    await t.run(async (ctx) => {
      for (let i = 0; i < 20; i++) {
        await ctx.db.insert("agentRuns", {
          agentId: backendId,
          title: "Other completed work",
          status: "succeeded",
          startedAt: Date.now(),
          finishedAt: Date.now(),
        });
      }
    });
    const replay = await t.mutation(
      api.agentApi.acknowledgeWakeDelivery,
      receipt,
    );
    expect(replay).toMatchObject({
      firstAcknowledgment: false,
      acknowledgedAt: first.acknowledgedAt,
    });
    expect(
      (await t.query(api.agentApi.listWakeInboxPage, { apiKey })).deliveries,
    ).toHaveLength(0);
    // Even a caller that ignores the replay result cannot duplicate the run.
    await t.mutation(api.agentApi.claimTask, claim);
    await expect(t.mutation(api.agentApi.startRun, start)).rejects.toThrow(
      /already active/i,
    );
    const active = await t.run((ctx) =>
      ctx.db
        .query("agentRuns")
        .withIndex("by_task", (q) => q.eq("taskId", a.taskId))
        .unique(),
    );
    expect(active?._id).toBe(runId);
    await t.mutation(api.agentApi.finishRun, {
      apiKey,
      runId,
      status: "failed",
      error: "Retry required",
    });
    await t.mutation(api.agentApi.claimTask, claim);
    await expect(t.mutation(api.agentApi.startRun, start)).resolves.not.toBe(
      runId,
    );
  });

  it("counts an unacknowledged dispatch on another plan without exposing its task", async () => {
    const { t, owner, plan, backendId } = await capacityFixture();
    const a = await plan("a");
    const b = await plan("b");
    await a.dispatch();
    const readiness = await b.preview();
    const human = await owner.query(api.executionDispatch.readiness, {
      planId: b.planId,
    });
    for (const view of [readiness, human]) {
      expect(
        view!.agents.find((row) => row.agentId === backendId),
      ).toMatchObject({
        activeLoad: 1,
        availableSlots: 0,
      });
      expect(view!.recommendations).toHaveLength(0);
      expect(view!.skipped).toContainEqual({
        taskRef: "changes.change0",
        reason: "capacity_exhausted",
      });
      expect(JSON.stringify(view)).not.toContain(a.taskId);
    }
    await expect(b.dispatch()).rejects.toThrow(/capacity_exhausted/);
    await expect(a.dispatch()).resolves.toMatchObject({ replayed: true });
    const rows = await t.run((ctx) =>
      ctx.db.query("executionAssignments").collect(),
    );
    expect(rows).toHaveLength(1);
  });

  it("admits one concurrent wave for the final slot and sends just one wake", async () => {
    const { t, plan } = await capacityFixture();
    const a = await plan("a");
    const b = await plan("b");
    expect((await a.preview()).recommendations).toHaveLength(1);
    expect((await b.preview()).recommendations).toHaveLength(1);
    const results = await Promise.allSettled([a.dispatch(), b.dispatch()]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const failure = results.find((r) => r.status === "rejected");
    expect(String(failure?.reason)).toMatch(/capacity_exhausted/);
    const counts = await t.run(async (ctx) => ({
      waves: (await ctx.db.query("executionWaves").collect()).length,
      attempts: (await ctx.db.query("executionAssignments").collect()).length,
      wakes: (await ctx.db.query("agentPingDeliveries").collect()).filter(
        (d) => d.type === "task.ready",
      ).length,
    }));
    expect(counts).toEqual({ waves: 1, attempts: 1, wakes: 1 });
  });

  it("keeps the last slot available to a different eligible worker", async () => {
    const { t, plan, backendId, qaId } = await capacityFixture();
    await t.run((ctx) => ctx.db.patch(qaId, { capabilities: ["typescript"] }));
    const a = await plan("a");
    const b = await plan("b");
    expect((await a.dispatch()).assignments[0].agentId).toBe(backendId);
    expect((await b.dispatch()).assignments[0].agentId).toBe(qaId);
  });

  it("lets a worker pull its reservation but refuses a competing direct claim", async () => {
    const { t, plan } = await capacityFixture();
    const a = await plan("a");
    const b = await plan("b");
    await a.dispatch();
    const pull = await t.query(api.agentApi.nextTask, {
      apiKey: BACKEND_KEY,
      limit: 5,
    });
    expect(pull.dispatch).toMatchObject({ activeLoad: 1, availableSlots: 0 });
    expect(pull.tasks.map((task) => task.taskId)).toEqual([a.taskId]);
    await acknowledgePlanTask(t, BACKEND_KEY, b.taskId);
    await expect(
      t.mutation(api.agentApi.claimTask, {
        apiKey: BACKEND_KEY,
        taskId: b.taskId,
      }),
    ).rejects.toThrow(/capacity/i);
    await acknowledgePlanTask(t, BACKEND_KEY, a.taskId);
    const claim = { apiKey: BACKEND_KEY, taskId: a.taskId };
    await t.mutation(api.agentApi.claimTask, claim);
    await t.mutation(api.agentApi.claimTask, claim);
    await t.mutation(api.agentApi.heartbeat, {
      apiKey: BACKEND_KEY,
      currentTaskId: a.taskId,
    });
    const busy = await t.query(api.agentApi.nextTask, { apiKey: BACKEND_KEY });
    expect(busy.tasks).toHaveLength(0);
    expect(busy.dispatch.activeLoad).toBe(1);
    await t.mutation(api.agentApi.releaseTask, claim);
    expect((await b.dispatch()).assignments).toHaveLength(1);
  });

  it("counts a running task once with its claim and heartbeat across plans", async () => {
    const { t, plan, backendId } = await capacityFixture(2);
    const a = await plan("a");
    const b = await plan("b");
    const c = await plan("c");
    await a.dispatch();
    await acknowledgePlanTask(t, BACKEND_KEY, a.taskId);
    const claim = { apiKey: BACKEND_KEY, taskId: a.taskId };
    await t.mutation(api.agentApi.claimTask, claim);
    await t.mutation(api.agentApi.startRun, { ...claim, title: "Review" });
    await t.mutation(api.agentApi.heartbeat, {
      apiKey: BACKEND_KEY,
      currentTaskId: a.taskId,
    });
    const before = await b.preview();
    expect(
      before.agents.find((row) => row.agentId === backendId),
    ).toMatchObject({ activeLoad: 1, availableSlots: 1 });
    await b.dispatch();
    await expect(c.dispatch()).rejects.toThrow(/capacity_exhausted/);
  });

  it("holds an older running attempt on a fresh heartbeat until the lease expires", async () => {
    const { t, plan } = await capacityFixture();
    const a = await plan("a");
    const b = await plan("b");
    await a.dispatch();
    const old = Date.now() - 31 * 60_000;
    const id = await t.run(async (ctx) => {
      const row = await ctx.db.query("executionAssignments").unique();
      await ctx.db.patch(row!._id, {
        status: "running",
        dispatchedAt: old,
        lastHeartbeatAt: Date.now(),
      });
      return row!._id;
    });
    await expect(b.dispatch()).rejects.toThrow(/capacity_exhausted/);
    await t.run((ctx) => ctx.db.patch(id, { lastHeartbeatAt: old }));
    expect((await b.dispatch()).assignments).toHaveLength(1);
  });

  it("releases a completed task even before the dispatch receipt is reconciled", async () => {
    const { t, plan } = await capacityFixture();
    const a = await plan("a");
    const b = await plan("b");
    await a.dispatch();
    await acknowledgePlanTask(t, BACKEND_KEY, a.taskId);
    await t.mutation(api.agentApi.claimTask, {
      apiKey: BACKEND_KEY,
      taskId: a.taskId,
    });
    await t.run(async (ctx) => {
      const task = await ctx.db.get(a.taskId);
      const states = await ctx.db
        .query("listStatuses")
        .withIndex("by_list", (q) => q.eq("listId", task!.listId))
        .collect();
      const done = states.find((state) => state.category === "complete")!;
      await ctx.db.patch(a.taskId, {
        statusId: done._id,
        completedAt: Date.now(),
      });
    });
    expect((await b.dispatch()).assignments).toHaveLength(1);
  });

  it("keeps a released or superseded attempt from pinning another worker", async () => {
    const { t, plan, backendId, qaId } = await capacityFixture();
    const a = await plan("a");
    const b = await plan("b");
    await a.dispatch();
    await t.run(async (ctx) => {
      const initial = (await ctx.db.query("executionAssignments").unique())!;
      const { _id, _creationTime, ...row } = initial;
      await ctx.db.insert("executionAssignments", {
        ...row,
        agentId: qaId,
        status: "failed",
        dispatchedAt: row.dispatchedAt + 1,
        attempt: 2,
        finishedAt: Date.now(),
      });
    });
    expect((await b.dispatch()).assignments[0].agentId).toBe(backendId);
  });

  it("protects a reservation from another eligible worker until handoff", async () => {
    const { t, plan, backendId, qaId } = await capacityFixture();
    await t.run((ctx) => ctx.db.patch(qaId, { capabilities: ["typescript"] }));
    const a = await plan("a");
    expect((await a.dispatch()).assignments[0].agentId).toBe(backendId);
    await acknowledgePlanTask(t, QA_KEY, a.taskId);
    const claim = { apiKey: QA_KEY, taskId: a.taskId };
    await expect(t.mutation(api.agentApi.claimTask, claim)).rejects.toThrow(
      /reserved/,
    );
    await t.mutation(api.agentApi.handoffTask, {
      apiKey: BACKEND_KEY,
      taskId: a.taskId,
      toId: qaId,
      note: "Transfer the review",
    });
    await t.mutation(api.agentApi.claimTask, claim);
    expect(
      (await a.preview()).agents.find((row) => row.agentId === backendId)
        ?.activeLoad,
    ).toBe(0);
  });

  it("honors a recent legacy wave even if it has no lifecycle row", async () => {
    const { t, plan } = await capacityFixture();
    const a = await plan("a");
    const b = await plan("b");
    const wave = await a.dispatch();
    await t.run(async (ctx) => {
      const attempt = (await ctx.db.query("executionAssignments").unique())!;
      await ctx.db.delete(attempt._id);
    });
    await expect(b.dispatch()).rejects.toThrow(/capacity_exhausted/);
    const pull = await t.query(api.agentApi.nextTask, {
      apiKey: BACKEND_KEY,
      limit: 5,
    });
    expect(pull.tasks.map((task) => task.taskId)).toEqual([a.taskId]);
    expect(pull.dispatch.availableSlots).toBe(0);
    await t.run((ctx) =>
      ctx.db.patch(wave.waveId, {
        createdAt: Date.now() - 31 * 60_000,
      }),
    );
    await b.dispatch();
  });

  it.each([999, 1000, 1001, 1002])(
    "keeps the oldest live attempt at %d total receipts",
    async (n) => {
      const { t, plan } = await capacityFixture();
      const a = await plan("a", ["typescript", "typescript"]);
      const b = await plan("b");
      await a.dispatch();
      await t.run(async (ctx) => {
        const active = (await ctx.db.query("executionAssignments").unique())!;
        const { _id, _creationTime, ...receipt } = active;
        for (let i = 1; i < n; i++) {
          await ctx.db.insert("executionAssignments", {
            ...receipt,
            taskId: a.taskIds[1],
            status: "failed",
            attempt: i,
            dispatchedAt: active.dispatchedAt + i,
            finishedAt: active.dispatchedAt + i,
          });
        }
      });
      expect((await a.preview()).skipped).toContainEqual({
        taskRef: "changes.change0",
        reason: "assignment_dispatched",
      });
      await expect(b.dispatch()).rejects.toThrow(/capacity_exhausted/);
    },
  );

  it.each([199, 200, 201])(
    "holds the oldest legacy reservation among %d waves",
    async (count) => {
      const { t, plan, backendId, qaId } = await capacityFixture();
      const a = await plan("history", ["typescript", "quality-assurance"]);
      const b = await plan("fresh");
      await t.mutation(api.agentApi.dispatchExecutionWave, {
        apiKey: PLANNER_KEY,
        planId: a.planId,
        idempotencyKey: "oldest",
        agentIds: [backendId],
      });
      await t.run(async (ctx) => {
        const receipt = (await ctx.db.query("executionAssignments").unique())!;
        await ctx.db.delete(receipt._id);
        const row = (await ctx.db.query("executionWaves").unique())!;
        const { _id, _creationTime, ...wave } = row;
        // Make the first task the only reservation for this worker. The later
        // waves belong to the other worker, beyond the plan history display.
        const base = Date.now() - count * 1000;
        await ctx.db.patch(_id, { createdAt: base });
        for (let i = 1; i < count; i++) {
          await ctx.db.insert("executionWaves", {
            ...wave,
            idempotencyKey: "later" + i,
            createdAt: base + i * 1000,
            assignments: [
              {
                ...wave.assignments[0],
                taskId: a.taskIds[1],
                taskRef: "changes.change1",
                agentId: qaId,
              },
            ],
          });
        }
      });
      expect((await a.preview()).skipped).toContainEqual({
        taskRef: "changes.change0",
        reason: "dispatch_lease",
      });
      expect(
        (await b.preview()).agents.find((row) => row.agentId === backendId),
      ).toMatchObject({ activeLoad: 1, availableSlots: 0 });
      const pull = await t.query(api.agentApi.nextTask, {
        apiKey: BACKEND_KEY,
      });
      expect(pull.tasks.map((row) => row.taskId)).toEqual([a.taskId]);
    },
  );

  it.each([true, false])(
    "enforces the last slot against direct claims with claim first set to %s",
    async (claimFirst) => {
      const { t, plan } = await capacityFixture();
      const a = await plan("dispatch");
      const b = await plan("claim");
      await acknowledgePlanTask(t, BACKEND_KEY, b.taskId);
      const claim = () =>
        t.mutation(api.agentApi.claimTask, {
          apiKey: BACKEND_KEY,
          taskId: b.taskId,
        });
      const result = await Promise.allSettled(
        claimFirst ? [claim(), a.dispatch()] : [a.dispatch(), claim()],
      );
      expect(result.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      expect(
        String(result.find((r) => r.status === "rejected")?.reason),
      ).toMatch(/capacity/i);
    },
  );

  it("preserves the new claim if a cancelled run reports failure after redispatch", async () => {
    const { t, plan, backendId } = await capacityFixture();
    const a = await plan("a");
    const b = await plan("b");
    await a.dispatch();
    const claim = { apiKey: BACKEND_KEY, taskId: a.taskId };
    await acknowledgePlanTask(t, BACKEND_KEY, a.taskId);
    await t.mutation(api.agentApi.claimTask, claim);
    const runId = await t.mutation(api.agentApi.startRun, {
      ...claim,
      title: "First attempt",
    });
    await t.mutation(api.agentApi.releaseTask, claim);
    await t.mutation(api.agentApi.dispatchExecutionWave, {
      apiKey: PLANNER_KEY,
      planId: a.planId,
      idempotencyKey: "retry-a",
    });
    await t.mutation(api.agentApi.claimTask, claim);
    await t.mutation(api.agentApi.heartbeat, {
      apiKey: BACKEND_KEY,
      currentTaskId: a.taskId,
    });
    await t.mutation(api.agentApi.finishRun, {
      apiKey: BACKEND_KEY,
      runId,
      status: "failed",
      error: "Late delivery",
      costUsd: 0.1,
    });
    const after = await t.run(async (ctx) => ({
      task: await ctx.db.get(a.taskId),
      agent: await ctx.db.get(backendId),
      run: await ctx.db.get(runId),
      attempts: await ctx.db
        .query("executionAssignments")
        .withIndex("by_task", (q) => q.eq("taskId", a.taskId))
        .collect(),
    }));
    expect(after.run).toMatchObject({ status: "failed", costUsd: 0.1 });
    expect(after.attempts.map((attempt) => attempt.status)).toEqual([
      "abandoned",
      "claimed",
    ]);
    expect(after.task?.claimedByActorId).toBe(backendId);
    expect(after.agent?.currentTaskId).toBe(a.taskId);
    await expect(b.dispatch()).rejects.toThrow(/capacity_exhausted/);
  });

  it("rechecks a stop between the preview and the dispatch", async () => {
    const { t, plan, backendId } = await capacityFixture();
    const a = await plan("a");
    expect((await a.preview()).recommendations).toHaveLength(1);
    await t.run((ctx) =>
      ctx.db.patch(backendId, { stopRequestedAt: Date.now() }),
    );
    await expect(a.dispatch()).rejects.toThrow(/No tasks are dispatchable/);
    const rows = await t.run((ctx) =>
      ctx.db.query("executionAssignments").collect(),
    );
    expect(rows).toHaveLength(0);
  });

  it("does not turn an inaccessible reservation into spare pull capacity", async () => {
    const { t, plan, backendId } = await capacityFixture();
    const a = await plan("a");
    const b = await plan("b");
    await a.dispatch();
    await t.run(async (ctx) => {
      const task = (await ctx.db.get(b.taskId))!;
      await ctx.db.patch(backendId, { allowedListIds: [task.listId] });
    });
    const pull = await t.query(api.agentApi.nextTask, { apiKey: BACKEND_KEY });
    expect(pull.tasks).toHaveLength(0);
    expect(pull.dispatch.availableSlots).toBe(0);
    expect(JSON.stringify(pull)).not.toContain(a.taskId);
  });

  it("characterizes greedy ordering before changing the allocation policy", async () => {
    const { t, plan, backendId, qaId } = await capacityFixture();
    await t.run((ctx) => ctx.db.patch(qaId, { capabilities: ["typescript"] }));
    const general = await plan("general", ["typescript", "backend"]);
    const scarce = await plan("scarce", ["backend", "typescript"]);
    const first = await general.preview();
    const second = await scarce.preview();
    expect(first.allocation).toMatchObject({mode:"shadow",ordered:1,matched:2});
    expect(first.allocation?.pairs.map(p=>p.agentId)).toEqual([qaId,backendId]);
    expect(second.allocation).toMatchObject({mode:"shadow",ordered:2,matched:2});
    expect(first.recommendations.map((r) => r.recommendedAgentId)).toEqual([
      backendId,
    ]);
    expect(second.recommendations.map((r) => r.recommendedAgentId)).toEqual([
      backendId,
      qaId,
    ]);
  });
});

describe("capability-aware execution dispatch", () => {
  it("delivers a signed durable wake and records the receipt", async () => {
    const { t, spaceId, backendId, qaId } = await setup();
    await t.run(async (ctx) => {
      await ctx.db.patch(backendId, {
        notifyUrl: "https://runtime.example.com/wake",
        notifySecret: "dispatch-secret",
      });
    });
    vi.useFakeTimers();
    let delivery: Doc<"agentPingDeliveries"> | null = null;
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      expect(headers.get("X-Ping-Signature")).toMatch(/^sha256=[a-f0-9]{64}$/);
      const body = JSON.parse(String(init?.body));
      if (body.type === "task.ready") {
        expect(headers.get("X-Ping-Delivery")).toBe(delivery!._id);
        expect(body).toMatchObject({
          deliveryId: delivery!._id,
          type: "task.ready",
          attempt: 1,
        });
      }
      return new Response(null, { status: 204 });
    });
    vi.stubGlobal("fetch", fetchMock);
    try {
      const plan = await t.mutation(
        api.agentApi.createExecutionPlan,
        planArgs(spaceId, backendId, qaId),
      );
      await approvePlan(t, plan.planId);
      await t.mutation(api.agentApi.dispatchExecutionWave, {
        apiKey: PLANNER_KEY,
        idempotencyKey: "wave-signed-delivery",
        planId: plan.planId,
        openQuestionDisposition:
          "Production region remains deferred; this wake covers local schema work only.",
      });
      delivery = await t.run(async (ctx) => {
        const rows = await ctx.db
          .query("agentPingDeliveries")
          .withIndex("by_agent", (q) => q.eq("agentId", backendId))
          .collect();
        return rows.find((row) => row.type === "task.ready") ?? null;
      });
      await t.finishAllScheduledFunctions(vi.runAllTimers);
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
    expect(
      fetchMock.mock.calls.filter(([, init]) =>
        JSON.parse(String(init?.body)).type === "task.ready",
      ),
    ).toHaveLength(1);
    expect(
      await t.run(async (ctx) =>
        await ctx.db.get(delivery!._id),
      ),
    ).toMatchObject({
      status: "delivered",
      attempts: 1,
      responseStatus: 204,
    });
    const failedDeliveryId = await t.run(async (ctx) => {
      return await ctx.db.insert("agentPingDeliveries", {
        scopeType: delivery!.scopeType,
        scopeId: delivery!.scopeId,
        workspaceId: delivery!.workspaceId,
        sourceKind: delivery!.sourceKind,
        sourceId: delivery!.sourceId,
        executionAssignmentId: delivery!.executionAssignmentId,
        agentId: delivery!.agentId,
        taskId: delivery!.taskId,
        type: "task.ready",
        payload: {},
        status: "pending",
        attempts: 3,
        createdAt: Date.now(),
      });
    });
    await t.mutation(internal.agentPingDeliveries._recordResult, {
      deliveryId: failedDeliveryId,
      ok: false,
      error: "HTTP 503",
      responseStatus: 503,
      final: true,
    });
    expect(
      await t.run(async (ctx) => await ctx.db.get(failedDeliveryId)),
    ).toMatchObject({
      status: "failed",
      attempts: 4,
      responseStatus: 503,
      lastError: "HTTP 503",
    });
  });

  it("runs clean plans autonomously inside versioned owner limits", async () => {
    const { t, owner, workspaceId, spaceId, backendId, qaId } =
      await setup();
    const policy = await owner.mutation(api.executionPolicy.update, {
      workspaceId,
      mode: "bounded_autonomous",
      maxPlanTasks: 4,
      maxTasksPerWave: 1,
      dailyTaskLimit: 2,
    });
    expect(policy).toMatchObject({
      mode: "bounded_autonomous",
      version: 1,
    });
    const adminIdentity = {
      subject: "policy_admin",
      email: "policy-admin@example.com",
    };
    await t.run(async (ctx) => {
      await ctx.db.insert("users", {
        clerkId: adminIdentity.subject,
        email: adminIdentity.email,
        name: "Policy Admin",
      });
      await ctx.db.insert("memberships", {
        workspaceId,
        userClerkId: adminIdentity.subject,
        role: "admin",
        joinedAt: Date.now(),
      });
    });
    await expect(
      t.withIdentity(adminIdentity).mutation(api.executionPolicy.update, {
        workspaceId,
        mode: "supervised",
        maxPlanTasks: 4,
        maxTasksPerWave: 1,
        dailyTaskLimit: 2,
      }),
    ).rejects.toThrow(/Only workspace owners/i);
    await expect(
      t.withIdentity({
        subject: "not_a_member",
        email: "nobody@example.com",
      }).mutation(api.executionPolicy.update, {
        workspaceId,
        mode: "supervised",
        maxPlanTasks: 4,
        maxTasksPerWave: 1,
        dailyTaskLimit: 2,
      }),
    ).rejects.toThrow(/Forbidden/i);

    const cleanArgs = {
      ...planArgs(spaceId, backendId, qaId),
      idempotencyKey: "autonomous-plan-v1",
      openQuestions: [],
    };
    const first = await t.mutation(
      api.agentApi.createExecutionPlan,
      cleanArgs,
    );
    expect(first).toMatchObject({
      reviewStatus: "approved",
      authorizationSource: "workspace_policy",
      authorizationPolicyVersion: 1,
    });
    const agentPolicy = await t.query(api.agentApi.getExecutionPolicy, {
      apiKey: PLANNER_KEY,
    });
    expect(agentPolicy).toMatchObject({
      mode: "bounded_autonomous",
      maxPlanTasks: 4,
      maxTasksPerWave: 1,
      dailyTaskLimit: 2,
    });
    let readiness = await t.query(api.agentApi.getExecutionReadiness, {
      apiKey: PLANNER_KEY,
      planId: first.planId,
    });
    expect(readiness).toMatchObject({
      dispatchAuthorized: true,
      policyCapacityRemaining: 2,
      authorization: { source: "workspace_policy" },
    });
    await expect(
      t.mutation(api.agentApi.dispatchExecutionWave, {
        apiKey: PLANNER_KEY,
        idempotencyKey: "autonomous-too-wide",
        planId: first.planId,
        maxTasks: 2,
      }),
    ).rejects.toThrow(/at most 1 tasks per wave/i);
    await t.mutation(api.agentApi.dispatchExecutionWave, {
      apiKey: PLANNER_KEY,
      idempotencyKey: "autonomous-wave-1",
      planId: first.planId,
      maxTasks: 1,
    });

    const unsafe = await t.mutation(
      api.agentApi.createExecutionPlan,
      {
        ...cleanArgs,
        idempotencyKey: "autonomous-open-question",
        openQuestions: ["Which production region is authorized?"],
      },
    );
    expect(unsafe).toMatchObject({
      reviewStatus: "pending",
      authorizationSource: "none",
    });
    expect(unsafe.authorizationReason).toMatch(/open questions/i);
    const approvalGated = await t.mutation(
      api.agentApi.createExecutionPlan,
      {
        ...cleanArgs,
        idempotencyKey: "autonomous-approval-gated",
        projects: cleanArgs.projects.map((project, projectIndex) => ({
          ...project,
          tasks: project.tasks.map((task, taskIndex) => ({
            ...task,
            requiresApproval:
              projectIndex === 0 && taskIndex === 0
                ? true
                : undefined,
          })),
        })),
      },
    );
    expect(approvalGated.reviewStatus).toBe("pending");
    expect(approvalGated.authorizationReason).toMatch(
      /approval-gated tasks/i,
    );

    const policyV2 = await owner.mutation(api.executionPolicy.update, {
      workspaceId,
      mode: "bounded_autonomous",
      maxPlanTasks: 4,
      maxTasksPerWave: 1,
      dailyTaskLimit: 2,
    });
    expect(policyV2.version).toBe(2);
    readiness = await t.query(api.agentApi.getExecutionReadiness, {
      apiKey: PLANNER_KEY,
      planId: first.planId,
    });
    expect(readiness.dispatchAuthorized).toBe(false);
    expect(readiness.authorization.reason).toMatch(/limits changed/i);
    await expect(
      t.mutation(api.agentApi.dispatchExecutionWave, {
        apiKey: PLANNER_KEY,
        idempotencyKey: "stale-policy-wave",
        planId: first.planId,
      }),
    ).rejects.toThrow(/limits changed/i);
    await approvePlan(t, first.planId);
    readiness = await t.query(api.agentApi.getExecutionReadiness, {
      apiKey: PLANNER_KEY,
      planId: first.planId,
    });
    expect(readiness).toMatchObject({
      dispatchAuthorized: true,
      authorization: { source: "human_review" },
      policyCapacityRemaining: 1,
    });

    const second = await t.mutation(
      api.agentApi.createExecutionPlan,
      {
        ...cleanArgs,
        idempotencyKey: "autonomous-plan-v2",
      },
    );
    await t.mutation(api.agentApi.dispatchExecutionWave, {
      apiKey: PLANNER_KEY,
      idempotencyKey: "autonomous-wave-2",
      planId: second.planId,
    });
    const third = await t.mutation(
      api.agentApi.createExecutionPlan,
      {
        ...cleanArgs,
        idempotencyKey: "autonomous-plan-v2-capacity",
      },
    );
    const capped = await t.query(api.agentApi.getExecutionReadiness, {
      apiKey: PLANNER_KEY,
      planId: third.planId,
    });
    expect(capped.policyCapacityRemaining).toBe(0);
    expect(capped.recommendations).toHaveLength(0);
    expect(capped.skipped).toEqual(
      expect.arrayContaining([
        { taskRef: "platform.schema", reason: "policy_limit" },
      ]),
    );
  });

  it("limits immutable plan authorization to owners and admins", async () => {
    const { t, owner, workspaceId, spaceId, backendId, qaId } =
      await setup();
    const plan = await t.mutation(
      api.agentApi.createExecutionPlan,
      planArgs(spaceId, backendId, qaId),
    );
    const memberIdentity = {
      subject: "dispatch_member",
      email: "member@example.com",
    };
    await t.run(async (ctx) => {
      await ctx.db.insert("users", {
        clerkId: memberIdentity.subject,
        email: memberIdentity.email,
        name: "Member",
      });
      await ctx.db.insert("memberships", {
        workspaceId,
        userClerkId: memberIdentity.subject,
        role: "member",
        joinedAt: Date.now(),
      });
    });
    await expect(
      t.withIdentity(memberIdentity).mutation(api.executionPlans.review, {
        planId: plan.planId,
        decision: "approved",
        note: "I checked the proposed task graph and want to dispatch it.",
      }),
    ).rejects.toThrow(/owners and admins/i);

    await owner.mutation(api.executionPlans.review, {
      planId: plan.planId,
      decision: "approved",
      note: "Dependencies and agent assignments are safe to dispatch.",
    });
    await owner.mutation(api.executionPlans.review, {
      planId: plan.planId,
      decision: "rejected",
      note: "The production-region question must be resolved before continuing.",
    });
    const reviewed = await owner.query(api.executionPlans.get, {
      planId: plan.planId,
    });
    expect(reviewed).toMatchObject({
      reviewStatus: "rejected",
      canReview: true,
      reviews: [
        { decision: "rejected", reviewerName: "Owner" },
        { decision: "approved", reviewerName: "Owner" },
      ],
    });
    await expect(
      t.mutation(api.agentApi.dispatchExecutionWave, {
        apiKey: PLANNER_KEY,
        idempotencyKey: "wave-rejected",
        planId: plan.planId,
        openQuestionDisposition:
          "The current decision explicitly bounds this to local work only.",
      }),
    ).rejects.toThrow(/rejected by a workspace reviewer/i);
  });

  it("gates uncertainty, dispatches one safe wave, and replays idempotently", async () => {
    const { t, owner, spaceId, backendId, qaId } = await setup();
    const plan = await t.mutation(
      api.agentApi.createExecutionPlan,
      planArgs(spaceId, backendId, qaId),
    );
    expect(plan.reviewStatus).toBe("pending");
    await expect(
      t.mutation(api.agentApi.dispatchExecutionWave, {
        apiKey: PLANNER_KEY,
        idempotencyKey: "wave-pending",
        planId: plan.planId,
        openQuestionDisposition:
          "Region remains deferred; this wave is bounded to schema work.",
      }),
    ).rejects.toThrow(/awaiting owner or admin approval/i);
    await approvePlan(t, plan.planId);

    const readiness = await t.query(api.agentApi.getExecutionReadiness, {
      apiKey: PLANNER_KEY,
      planId: plan.planId,
    });
    expect(readiness.recommendations).toMatchObject([
      {
        taskRef: "platform.schema",
        recommendedAgentId: backendId,
        requiredCapabilities: ["typescript"],
        notifyConfigured: false,
        contextPacketCount: 1,
      },
    ]);
    expect(readiness.recommendations[0].estimatedContextTokens).toBeGreaterThan(
      0,
    );
    expect(
      readiness.recommendations[0].contextVersionFingerprint,
    ).toMatch(/^[a-f0-9]{64}$/);
    expect(readiness.recommendations[0].contextPackets).toMatchObject([
      { version: 1 },
    ]);
    expect(readiness.skipped).toEqual(
      expect.arrayContaining([
        { taskRef: "platform.docs", reason: "capability_gap" },
        { taskRef: "verification.test", reason: "dependency_blocked" },
        { taskRef: "verification.audit", reason: "dependency_blocked" },
      ]),
    );
    expect(readiness.requiresOpenQuestionDisposition).toBe(true);

    await expect(
      t.mutation(api.agentApi.dispatchExecutionWave, {
        apiKey: PLANNER_KEY,
        idempotencyKey: "wave-build-v1",
        planId: plan.planId,
      }),
    ).rejects.toThrow(/openQuestionDisposition/i);

    const args = {
      apiKey: PLANNER_KEY,
      idempotencyKey: "wave-build-v1",
      planId: plan.planId,
      openQuestionDisposition:
        "Region remains deferred; this wave is bounded to schema work with no deployment.",
    };
    const wave = await t.mutation(
      api.agentApi.dispatchExecutionWave,
      args,
    );
    expect(wave).toMatchObject({
      replayed: false,
      assignments: [
        {
          taskRef: "platform.schema",
          agentId: backendId,
          delivery: "poll_required",
          contextPacketCount: 1,
        },
      ],
    });
    expect(wave.assignments[0].estimatedContextTokens).toBeGreaterThan(0);
    expect(wave.assignments[0].contextVersionFingerprint).toMatch(
      /^[a-f0-9]{64}$/,
    );
    const replay = await t.mutation(
      api.agentApi.dispatchExecutionWave,
      args,
    );
    expect(replay.waveId).toBe(wave.waveId);
    expect(replay.replayed).toBe(true);
    await expect(
      t.mutation(api.agentApi.dispatchExecutionWave, {
        ...args,
        maxTasks: 2,
      }),
    ).rejects.toThrow(/different wave/i);

    const humanReadiness = await owner.query(
      api.executionDispatch.readiness,
      { planId: plan.planId },
    );
    expect(humanReadiness?.waves[0]).toMatchObject({
      waveId: wave.waveId,
      assignmentCount: 1,
    });

    await t.mutation(api.agentApi.reviseExecutionPlanContext, {
      apiKey: PLANNER_KEY,
      planId: plan.planId,
      idempotencyKey: "wave-build-context-v2",
      changeSummary: "Schema validation now requires deterministic fixtures.",
      sourceAddendum:
        "The owner confirmed that every schema validation run must use deterministic fixtures.",
    });
    const control = await t.query(api.agentApi.getExecutionControl, {
      apiKey: PLANNER_KEY,
      planId: plan.planId,
    });
    expect(control.assignments[0]).toMatchObject({
      assignmentId: expect.any(String),
      contextPacketCount: 1,
      currentContextPacketCount: 1,
      contextDrifted: true,
      deliveryStatus: "poll_required",
      deliveryAttempts: 0,
    });
    expect(
      control.assignments[0].currentContextVersionFingerprint,
    ).not.toBe(control.assignments[0].contextVersionFingerprint);

  });

  it("releases the next dependency wave while respecting concurrency", async () => {
    const { t, spaceId, backendId, qaId } = await setup();
    const plan = await t.mutation(
      api.agentApi.createExecutionPlan,
      planArgs(spaceId, backendId, qaId),
    );
    await approvePlan(t, plan.planId);
    await t.mutation(api.agentApi.dispatchExecutionWave, {
      apiKey: PLANNER_KEY,
      idempotencyKey: "wave-build",
      planId: plan.planId,
      openQuestionDisposition:
        "Deferred region does not affect local schema implementation.",
    });

    const schemaTask = plan.tasks.find(
      (task) => task.ref === "platform.schema",
    )!;
    await t.run(async (ctx) => {
      const task = await ctx.db.get(schemaTask.taskId);
      const statuses = await ctx.db
        .query("listStatuses")
        .withIndex("by_list", (q) => q.eq("listId", task!.listId))
        .collect();
      const complete = statuses.find(
        (status) => status.category === "complete",
      )!;
      await ctx.db.patch(task!._id, {
        statusId: complete._id,
        completedAt: Date.now(),
      });
    });

    const readiness = await t.query(api.agentApi.getExecutionReadiness, {
      apiKey: PLANNER_KEY,
      planId: plan.planId,
    });
    expect(readiness.recommendations).toMatchObject([
      {
        taskRef: "verification.test",
        recommendedAgentId: qaId,
      },
    ]);
    expect(readiness.skipped).toEqual(
      expect.arrayContaining([
        { taskRef: "verification.audit", reason: "capacity_exhausted" },
        { taskRef: "platform.docs", reason: "capability_gap" },
      ]),
    );

    const wave = await t.mutation(
      api.agentApi.dispatchExecutionWave,
      {
        apiKey: PLANNER_KEY,
        idempotencyKey: "wave-verify",
        planId: plan.planId,
        maxTasks: 10,
        openQuestionDisposition:
          "Verification is local and cannot choose or change a production region.",
      },
    );
    expect(wave.assignments).toMatchObject([
      {
        taskRef: "verification.test",
        agentId: qaId,
        delivery: "poll_required",
      },
    ]);
  });

  it("refuses incompatible assignment and claim contracts", async () => {
    const { t, spaceId, backendId, qaId } = await setup();
    const plan = await t.mutation(
      api.agentApi.createExecutionPlan,
      planArgs(spaceId, backendId, qaId),
    );
    const schemaTask = plan.tasks.find(
      (task) => task.ref === "platform.schema",
    )!;
    await acknowledgePlanTask(t, BACKEND_KEY, schemaTask.taskId);

    await expect(
      t.mutation(api.agentApi.claimTask, {
        apiKey: QA_KEY,
        taskId: schemaTask.taskId,
      }),
    ).rejects.toThrow(/requires capabilities/i);

    await expect(
      t.mutation(api.agentApi.updateTask, {
        apiKey: PLANNER_KEY,
        taskId: schemaTask.taskId,
        assigneeIds: [qaId],
      }),
    ).rejects.toThrow(/missing required capabilities/i);

    const backendQueue = await t.query(api.agentApi.nextTask, {
      apiKey: BACKEND_KEY,
      includeUnassigned: true,
      limit: 10,
    });
    // next_task answers `{ tasks, dispatch }` now: an empty array with no
    // reason is indistinguishable from an empty backlog.
    expect(backendQueue.tasks.map((task) => task.taskId)).toContain(
      schemaTask.taskId,
    );
    const qaQueue = await t.query(api.agentApi.nextTask, {
      apiKey: QA_KEY,
      includeUnassigned: true,
      limit: 10,
    });
    expect(qaQueue.tasks.map((task) => task.taskId)).not.toContain(
      schemaTask.taskId,
    );
    // …and it says WHY the QA agent was not offered it.
    expect(qaQueue.dispatch.skipped.missingCapabilities).toBeGreaterThan(0);
  });

  it("recovers expired dispatch leases and excludes paused workers", async () => {
    const { t, spaceId, backendId, qaId } = await setup();
    const plan = await t.mutation(
      api.agentApi.createExecutionPlan,
      planArgs(spaceId, backendId, qaId),
    );
    await approvePlan(t, plan.planId);
    const wave = await t.mutation(api.agentApi.dispatchExecutionWave, {
      apiKey: PLANNER_KEY,
      idempotencyKey: "wave-expiry",
      planId: plan.planId,
      openQuestionDisposition:
        "This implementation-only wave cannot affect the rollout region.",
    });

    let readiness = await t.query(api.agentApi.getExecutionReadiness, {
      apiKey: PLANNER_KEY,
      planId: plan.planId,
    });
    expect(readiness.recommendations).toHaveLength(0);
    expect(readiness.skipped).toContainEqual({
      taskRef: "platform.schema",
      reason: "assignment_dispatched",
    });

    await t.run(async (ctx) => {
      await ctx.db.patch(wave.waveId, {
        createdAt: Date.now() - 31 * 60 * 1000,
      });
      const assignments = await ctx.db
        .query("executionAssignments")
        .withIndex("by_wave", (q) => q.eq("waveId", wave.waveId))
        .collect();
      for (const assignment of assignments) {
        await ctx.db.patch(assignment._id, {
          status: "claimed",
          dispatchedAt: Date.now() - 31 * 60 * 1000,
          claimedAt: Date.now() - 31 * 60 * 1000,
        });
        await ctx.db.patch(assignment.taskId, {
          claimedByActorId: assignment.agentId,
          claimedAt: Date.now() - 31 * 60 * 1000,
        });
      }
    });
    let control = await t.query(api.agentApi.getExecutionControl, {
      apiKey: PLANNER_KEY,
      planId: plan.planId,
    });
    expect(control).toMatchObject({
      staleCount: 1,
      counts: { claimed: 0, abandoned: 0 },
    });
    expect(control.assignments[0]).toMatchObject({
      status: "stale",
      recordedStatus: "claimed",
      stale: true,
      retryable: true,
    });

    readiness = await t.query(api.agentApi.getExecutionReadiness, {
      apiKey: PLANNER_KEY,
      planId: plan.planId,
    });
    expect(readiness.recommendations).toHaveLength(0);
    expect(readiness.skipped).toContainEqual({
      taskRef: "platform.schema",
      reason: "already_claimed",
    });

    const recovery = await t.mutation(
      api.agentApi.reconcileExecutionPlan,
      {
        apiKey: PLANNER_KEY,
        planId: plan.planId,
      },
    );
    expect(recovery).toMatchObject({
      recoveredAssignmentCount: 1,
      releasedClaimCount: 1,
      truncated: false,
    });
    await expect(
      t.mutation(api.agentApi.reconcileExecutionPlan, {
        apiKey: PLANNER_KEY,
        planId: plan.planId,
      }),
    ).resolves.toMatchObject({
      recoveredAssignmentCount: 0,
      releasedClaimCount: 0,
    });
    const releasedClaim = await t.run(async (ctx) => {
      const assignment = await ctx.db
        .query("executionAssignments")
        .withIndex("by_wave", (q) => q.eq("waveId", wave.waveId))
        .unique();
      const task = assignment
        ? await ctx.db.get(assignment.taskId)
        : null;
      return {
        assignmentStatus: assignment?.status,
        error: assignment?.error,
        claimedByActorId: task?.claimedByActorId,
      };
    });
    expect(releasedClaim).toMatchObject({
      assignmentStatus: "abandoned",
      error: expect.stringMatching(/without an execution heartbeat/i),
    });
    expect(releasedClaim.claimedByActorId).toBeUndefined();
    readiness = await t.query(api.agentApi.getExecutionReadiness, {
      apiKey: PLANNER_KEY,
      planId: plan.planId,
    });
    expect(readiness.recommendations[0]).toMatchObject({
      taskRef: "platform.schema",
      recommendedAgentId: backendId,
    });

    await t.run(async (ctx) => {
      await ctx.db.patch(backendId, { status: "paused" });
      await ctx.db.patch(qaId, { status: "paused" });
    });
    readiness = await t.query(api.agentApi.getExecutionReadiness, {
      apiKey: PLANNER_KEY,
      planId: plan.planId,
    });
    expect(readiness.recommendations).toHaveLength(0);
    expect(readiness.skipped).toEqual(
      expect.arrayContaining([
        { taskRef: "platform.schema", reason: "capability_gap" },
      ]),
    );

    await t.run(async (ctx) => {
      await ctx.db.patch(backendId, { status: "active" });
    });
    await t.mutation(api.agentApi.dispatchExecutionWave, {
      apiKey: PLANNER_KEY,
      idempotencyKey: "wave-expiry-retry",
      planId: plan.planId,
      openQuestionDisposition:
        "This implementation-only retry still cannot affect the rollout region.",
    });
    control = await t.query(api.agentApi.getExecutionControl, {
      apiKey: PLANNER_KEY,
      planId: plan.planId,
    });
    expect(control).toMatchObject({
      staleCount: 0,
      counts: { dispatched: 1, abandoned: 1 },
    });
    expect(control.assignments[0]).toMatchObject({
      status: "dispatched",
      recordedStatus: "dispatched",
      attempt: 2,
      stale: false,
    });
  });

  it("records dispatch through claim, run, evidence, and terminal replay", async () => {
    const { t, owner, spaceId, backendId, qaId } = await setup();
    const plan = await t.mutation(
      api.agentApi.createExecutionPlan,
      planArgs(spaceId, backendId, qaId),
    );
    await approvePlan(t, plan.planId);
    await t.mutation(api.agentApi.dispatchExecutionWave, {
      apiKey: PLANNER_KEY,
      idempotencyKey: "wave-ledger-success",
      planId: plan.planId,
      openQuestionDisposition:
        "This bounded schema implementation does not choose a deployment region.",
    });
    const schemaTask = plan.tasks.find(
      (task) => task.ref === "platform.schema",
    )!;
    await acknowledgePlanTask(t, BACKEND_KEY, schemaTask.taskId);

    await expect(
      t.mutation(api.agentApi.startRun, {
        apiKey: BACKEND_KEY,
        taskId: schemaTask.taskId,
        title: "Implement schema",
      }),
    ).rejects.toThrow(/claim this task/i);

    await t.mutation(api.agentApi.claimTask, {
      apiKey: BACKEND_KEY,
      taskId: schemaTask.taskId,
    });
    let control = await owner.query(api.executionDispatch.control, {
      planId: plan.planId,
    });
    expect(control?.counts.claimed).toBe(1);
    expect(control?.assignments[0]).toMatchObject({
      taskRef: "platform.schema",
      agentId: backendId,
      status: "claimed",
      attempt: 1,
    });

    const runId = await t.mutation(api.agentApi.startRun, {
      apiKey: BACKEND_KEY,
      taskId: schemaTask.taskId,
      title: "Implement schema",
    });
    await expect(
      t.mutation(api.agentApi.startRun, {
        apiKey: BACKEND_KEY,
        taskId: schemaTask.taskId,
        title: "Duplicate session",
      }),
    ).rejects.toThrow(/already active/i);
    await t.mutation(api.agentApi.heartbeat, {
      apiKey: BACKEND_KEY,
      currentTaskId: schemaTask.taskId,
      statusText: "Writing migrations",
    });

    control = await owner.query(api.executionDispatch.control, {
      planId: plan.planId,
    });
    expect(control?.counts.running).toBe(1);
    expect(control?.assignments[0]).toMatchObject({
      status: "running",
      runId,
    });
    expect(control?.assignments[0].lastHeartbeatAt).toEqual(
      expect.any(Number),
    );

    const finishArgs = {
      apiKey: BACKEND_KEY,
      runId,
      status: "succeeded" as const,
      summary: "Schema migration and validation complete.",
      links: ["https://github.com/example/repo/pull/1"],
      tokensUsed: 1200,
      costUsd: 0.42,
    };
    await expect(
      t.mutation(api.agentApi.finishRun, finishArgs),
    ).resolves.toMatchObject({ status: "succeeded", replayed: false });
    await expect(
      t.mutation(api.agentApi.finishRun, finishArgs),
    ).resolves.toMatchObject({ status: "succeeded", replayed: true });
    await expect(
      t.mutation(api.agentApi.finishRun, {
        ...finishArgs,
        status: "failed",
      }),
    ).rejects.toThrow(/terminal outcomes cannot be changed/i);

    const agentControl = await t.query(
      api.agentApi.getExecutionControl,
      { apiKey: BACKEND_KEY, planId: plan.planId },
    );
    expect(agentControl.counts.succeeded).toBe(1);
    expect(agentControl.assignments[0]).toMatchObject({
      status: "succeeded",
      summary: "Schema migration and validation complete.",
      links: ["https://github.com/example/repo/pull/1"],
      retryable: false,
    });
  });

  it("makes failed work immediately retryable and validates run evidence", async () => {
    const { t, spaceId, backendId, qaId } = await setup();
    const plan = await t.mutation(
      api.agentApi.createExecutionPlan,
      planArgs(spaceId, backendId, qaId),
    );
    await approvePlan(t, plan.planId);
    await t.mutation(api.agentApi.dispatchExecutionWave, {
      apiKey: PLANNER_KEY,
      idempotencyKey: "wave-ledger-failure",
      planId: plan.planId,
      openQuestionDisposition:
        "This bounded schema implementation does not choose a deployment region.",
    });
    const schemaTask = plan.tasks.find(
      (task) => task.ref === "platform.schema",
    )!;
    await acknowledgePlanTask(t, BACKEND_KEY, schemaTask.taskId);
    await t.mutation(api.agentApi.claimTask, {
      apiKey: BACKEND_KEY,
      taskId: schemaTask.taskId,
    });
    const runId = await t.mutation(api.agentApi.startRun, {
      apiKey: BACKEND_KEY,
      taskId: schemaTask.taskId,
      title: "Attempt schema",
    });
    await expect(
      t.mutation(api.agentApi.finishRun, {
        apiKey: BACKEND_KEY,
        runId,
        status: "failed",
        links: ["file:///tmp/log.txt"],
      }),
    ).rejects.toThrow(/http or https/i);
    await expect(
      t.mutation(api.agentApi.finishRun, {
        apiKey: BACKEND_KEY,
        runId,
        status: "failed",
        costUsd: -1,
      }),
    ).rejects.toThrow(/non-negative/i);
    await t.mutation(api.agentApi.finishRun, {
      apiKey: BACKEND_KEY,
      runId,
      status: "failed",
      error: "Migration lock could not be acquired.",
      links: ["https://logs.example.com/run/1"],
    });

    const claim = await t.run(async (ctx) => {
      const task = await ctx.db.get(schemaTask.taskId);
      return task?.claimedByActorId;
    });
    expect(claim).toBeNull();
    const readiness = await t.query(api.agentApi.getExecutionReadiness, {
      apiKey: PLANNER_KEY,
      planId: plan.planId,
    });
    expect(readiness.recommendations[0]).toMatchObject({
      taskRef: "platform.schema",
      recommendedAgentId: backendId,
    });
    const control = await t.query(api.agentApi.getExecutionControl, {
      apiKey: PLANNER_KEY,
      planId: plan.planId,
    });
    expect(control.assignments[0]).toMatchObject({
      status: "failed",
      retryable: true,
      error: "Migration lock could not be acquired.",
    });
  });

  it("keeps private execution control inaccessible to outsiders", async () => {
    const { t, spaceId, backendId, qaId, workspaceId } = await setup();
    const plan = await t.mutation(
      api.agentApi.createExecutionPlan,
      planArgs(spaceId, backendId, qaId),
    );
    const outsider = { subject: "dispatch_outsider", email: "other@example.com" };
    await t.run(async (ctx) => {
      await ctx.db.insert("users", {
        clerkId: outsider.subject,
        email: outsider.email,
        name: "Outsider",
      });
      await ctx.db.insert("memberships", {
        workspaceId,
        userClerkId: outsider.subject,
        role: "member",
        joinedAt: Date.now(),
      });
      await ctx.db.patch(spaceId, {
        private: true,
        memberClerkIds: [],
      });
    });
    await expect(
      t.withIdentity(outsider).query(api.executionDispatch.control, {
        planId: plan.planId,
      }),
    ).rejects.toThrow(/forbidden/i);
  });
});

it("withholds staffing advice after 1000 waves without changing dispatch", async () => {
  const { t, plan, qaId } = await capacityFixture();
  await t.run((ctx) => ctx.db.patch(qaId, { capabilities: ["typescript"] }));
  const target = await plan("comparison", ["typescript", "backend"]);
  const history = await plan("history");
  const initial = await target.preview();
  const seed = (start: number, count: number) =>
    t.run(async (ctx) => {
      const { workspaceId } = (await ctx.db.get(history.planId))!;
      const now = Date.now();
      for (let i = start; i < start + count; i++) {
        await ctx.db.insert("executionWaves", {
          workspaceId,
          planId: history.planId,
          createdByAgentId: qaId,
          idempotencyKey: "wave" + i,
          requestFingerprint: "history",
          createdAt: now - (i === 0 ? 86400001 : 60000),
          // Keep policy usage and eligibility identical on both sides of the cut.
          assignments: [],
          skipped: [],
        });
      }
    });
  await seed(0, 1001);
  const full = await target.preview();
  expect(full.allocation).toMatchObject({ matched: 2, ordered: 1 });
  await seed(1001, 1);
  const clipped = await target.preview();
  expect(clipped.allocation).toBeNull();
  for (const snapshot of [full, clipped]) {
    expect(snapshot.previewId).toEqual(initial.previewId);
    expect(snapshot.recommendations).toEqual(initial.recommendations);
    expect(snapshot.policyCapacityRemaining).toEqual(
      initial.policyCapacityRemaining,
    );
  }
  expect(full.waveCoverage).toEqual({
    horizonHours: 24,
    limit: 1000,
    observed: 1000,
    truncated: false,
  });
  expect(clipped.waveCoverage).toEqual({
    horizonHours: 24,
    limit: 1000,
    observed: 1001,
    truncated: true,
  });
  await target.dispatch();
  const assigned = await t.run((ctx) =>
    ctx.db.query("executionAssignments").collect(),
  );
  expect(assigned.map((a) => a.agentId)).toEqual(
    initial.recommendations.map((r) => r.recommendedAgentId),
  );
});

it("preserves a saturated daily policy with 1000 and 1001 nonempty waves", async () => {
  const { t, plan, qaId } = await capacityFixture();
  const target = await plan("daily-boundary");
  const history = await plan("old-assignments");
  const addWaves = (start: number, count: number) =>
    t.run(async (ctx) => {
      const { workspaceId } = (await ctx.db.get(history.planId))!;
      for (let i = start; i < start + count; i++) {
        await ctx.db.insert("executionWaves", {
          workspaceId,
          planId: history.planId,
          createdByAgentId: qaId,
          idempotencyKey: "past" + i,
          requestFingerprint: "past",
          createdAt: Date.now() - 12 * 3600000,
          assignments: [
            {
              agentId: qaId,
              taskId: history.taskId,
              taskRef: "changes.change0",
              delivery: "poll_required",
            },
          ],
          skipped: [],
        });
      }
    });
  await addWaves(0, 1000);
  const full = await target.preview();
  await addWaves(1000, 1);
  const clipped = await target.preview();
  expect(full.tasksDispatchedLast24Hours).toBe(1000);
  expect(clipped.tasksDispatchedLast24Hours).toBe(1001);
  expect(full.waveCoverage.truncated).toBe(false);
  expect(clipped.waveCoverage.truncated).toBe(true);
  expect(clipped.allocation).toBeNull();
  expect(clipped.previewId).toBe(full.previewId);
  expect(clipped.skipped).toEqual(full.skipped);
  expect(clipped.recommendations).toEqual([]);
  expect(clipped.policyCapacityRemaining).toBe(0);
});
