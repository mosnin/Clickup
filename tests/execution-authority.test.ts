import { describe, expect, it } from "vitest";
import { api, internal } from "../convex/_generated/api";
import {
  acknowledgePlanTask,
  capacityFixture,
  BACKEND_KEY,
  PLANNER_KEY,
} from "./support/dispatch";

async function assignment() {
  const f = await capacityFixture();
  const { t, plan } = f;
  const a = await plan("authority");
  const { taskId, planId } = a;
  const claim = { apiKey: BACKEND_KEY, taskId };
  const task = () => t.run((ctx) => ctx.db.get(taskId));
  const { listId } = (await task())!;
  const statusId = (
    await t.run((ctx) =>
      ctx.db
        .query("listStatuses")
        .withIndex("by_list", (q) => q.eq("listId", listId))
        .collect(),
    )
  ).find((x) => x.category === "complete")!._id;
  const dispatch = (key: string) =>
    t.mutation(api.agentApi.dispatchExecutionWave, {
      planId,
      apiKey: PLANNER_KEY,
      idempotencyKey: key,
    });
  const start = async () => {
    await t.mutation(api.agentApi.claimTask, claim);
    return t.mutation(api.agentApi.startRun, { ...claim, title: "Work" });
  };
  await a.dispatch();
  await acknowledgePlanTask(t, BACKEND_KEY, taskId);
  const runId = await start();
  const finish = (id: typeof runId) =>
    t.mutation(api.agentApi.finishRun, {
      apiKey: BACKEND_KEY,
      runId: id,
      status: "succeeded",
      summary: "Verified",
    });
  const retry = async () => {
    await t.mutation(api.agentApi.finishRun, {
      apiKey: BACKEND_KEY,
      runId,
      status: "failed",
    });
    await dispatch("next");
    return start();
  };
  return {
    ...f,
    a,
    task,
    claim,
    taskId,
    planId,
    listId,
    statusId,
    runId,
    dispatch,
    start,
    finish,
    retry,
  };
}

describe("attempt authority", () => {
  it("does not let a late worker close its own replacement", async () => {
    const { t, claim, runId, finish, retry, task } = await assignment();
    const current = await retry();
    const close = (id?: typeof runId) =>
      t.mutation(api.agentApi.completeTask, { ...claim, runId: id });
    await expect(close()).rejects.toThrow(/run/i);
    await expect(close(runId)).rejects.toThrow(/run/i);
    await expect(close(current)).rejects.toThrow(/run/i);
    await finish(current);
    await expect(close(runId)).rejects.toThrow(/run/i);
    expect((await task())?.completedAt).toBeUndefined();
    expect((await close(current)).applied).toBe(true);
  });
  it.each(["update", "delete", "approval", "release", "gate"] as const)(
    "rejects a task only %s after redispatch",
    async (path) => {
      const { t, claim, statusId, task, retry, backendId } = await assignment();
      await retry();
      const actions = {
        update: () =>
          t.mutation(api.agentApi.updateTask, { ...claim, statusId }),
        delete: () => t.mutation(api.agentApi.deleteTask, claim),
        release: () => t.mutation(api.agentApi.releaseTask, claim),
        approval: () => t.mutation(api.agentApi.requestApproval, claim),
        gate: () =>
          t.mutation(api.agentApi.requestGate, { ...claim, statusId }),
      };
      await expect(actions[path]()).rejects.toThrow(/run|attempt|generation/i);
      expect((await task())?.claimedByActorId).toBe(backendId);
    },
  );
  it("permits an explicit status edit with the current successful run", async () => {
    const { t, claim, retry, finish, statusId, task } = await assignment();
    const runId = await retry();
    await finish(runId);
    await t.mutation(api.agentApi.updateTask, { ...claim, statusId, runId });
    expect((await task())?.statusId).toBe(statusId);
  });
  it("blocks lost plan authority even with valid run evidence", async () => {
    const { t, claim, runId, finish, planId } = await assignment();
    await finish(runId);
    await t.run((ctx) => ctx.db.patch(planId, { reviewStatus: "rejected" }));
    await expect(
      t.mutation(api.agentApi.completeTask, { ...claim, runId }),
    ).rejects.toThrow(/authority|authorized/i);
  });
  it("checks plan revision before allowing the old result", async () => {
    const { t, claim, runId, finish, planId } = await assignment();
    await finish(runId);
    await t.run((ctx) => ctx.db.patch(planId, { contextRevision: 1 }));
    await expect(
      t.mutation(api.agentApi.completeTask, { ...claim, runId }),
    ).rejects.toThrow(/authority|revision/i);
  });
});

async function proposed() {
  const f = await assignment();
  const { t, taskId, runId, finish, owner, claim } = f;
  await finish(runId);
  await t.run((ctx) => ctx.db.patch(taskId, { requiresApproval: true }));
  const result = await t.mutation(api.agentApi.completeTask, {
    ...claim,
    runId,
  });
  if (!result.pending || !result.effectId) throw Error("Missing proposal");
  const effectId = result.effectId;
  const decide = () =>
    owner.mutation(api.pendingEffects.decide, {
      ids: [effectId],
      decision: "approve",
    });
  return { ...f, effectId, decide };
}

describe("consent belongs to one attempt", () => {
  it("applies the current proposal once", async () => {
    const { decide, task } = await proposed();
    expect((await decide()).applied).toBe(1);
    expect((await decide()).applied).toBe(0);
    expect((await task())?.completedAt).toBeDefined();
  });
  it("does not transfer a pending decision to a later attempt", async () => {
    const { t, decide, dispatch, task, effectId, claim } = await proposed();
    await t.mutation(api.agentApi.releaseTask, claim);
    await dispatch("replacement");
    expect((await decide()).applied).toBe(0);
    expect((await t.run((ctx) => ctx.db.get(effectId)))?.state).toBe(
      "superseded",
    );
    expect((await task())?.approvedAt).toBeUndefined();
  });
  it.each([
    "scope",
    "stop",
    "spend",
    "actions",
    "policy",
    "revision",
    "capability",
    "owner",
    "role",
  ] as const)("checks %s again on human acceptance", async (change) => {
    const { t, taskId, decide, planId, backendId, task } = await proposed();
    await t.run(async (ctx) => {
      if (change === "scope")
        await ctx.db.patch(backendId, { allowedListIds: [] });
      if (change === "stop")
        await ctx.db.patch(backendId, { stopRequestedAt: 1 });
      if (change === "spend")
        await ctx.db.patch(backendId, { dailySpendUsdLimit: 0 });
      if (change === "actions")
        await ctx.db.patch(backendId, { dailyActionLimit: 0 });
      if (change === "policy")
        await ctx.db.patch(planId, { reviewStatus: "rejected" });
      if (change === "revision")
        await ctx.db.patch(planId, { contextRevision: 9 });
      if (change === "capability")
        await ctx.db.patch(backendId, { capabilities: [] });
      if (change === "owner")
        await ctx.db.patch(taskId, { assigneeClerkIds: [] });
      if (change === "role")
        await ctx.db.patch(backendId, { role: "readonly" });
    });
    await expect(decide()).rejects.toThrow();
    expect((await task())?.approvedAt).toBeUndefined();
    expect((await task())?.completedAt).toBeUndefined();
  });
});

describe("delayed and indirect writes", () => {
  it.each(["stop", "list", "spend", "actions"] as const)(
    "rechecks %s before materializing scheduled work",
    async (change) => {
      const { t, listId, backendId } = await assignment();
      const scheduledTaskId = await t.mutation(
        api.agentApi.createScheduledTask,
        {
          apiKey: BACKEND_KEY,
          listId,
          cadence: "hourly",
          title: "Delayed work",
        },
      );
      await t.run(async (ctx) => {
        await ctx.db.patch(scheduledTaskId, { nextRunAt: 1 });
        if (change === "stop")
          await ctx.db.patch(backendId, { stopRequestedAt: 1 });
        if (change === "list")
          await ctx.db.patch(backendId, { allowedListIds: [] });
        if (change === "spend")
          await ctx.db.patch(backendId, { dailySpendUsdLimit: 0 });
        if (change === "actions")
          await ctx.db.patch(backendId, { dailyActionLimit: 0 });
      });
      await t.action(internal.scheduledTasks.materializeOne, {
        scheduledTaskId,
      });
      const row = await t.run((ctx) => ctx.db.get(scheduledTaskId));
      expect(row?.lastRunAt).toBeUndefined();
      expect(row?.consecutiveFailures).toBe(1);
    },
  );
  it("refuses a human schedule when membership was removed", async () => {
    const { t, listId, owner } = await assignment();
    const scheduledTaskId = await owner.mutation(api.scheduledTasks.create, {
      listId,
      cadence: "hourly",
      title: "Owner work",
    });
    await t.run(async (ctx) => {
      await ctx.db.patch(scheduledTaskId, { nextRunAt: 1 });
      const member = await ctx.db.query("memberships").first();
      await ctx.db.delete(member!._id);
    });
    await t.action(internal.scheduledTasks.materializeOne, { scheduledTaskId });
    expect(
      (await t.run((ctx) => ctx.db.get(scheduledTaskId)))?.lastRunAt,
    ).toBeUndefined();
  });
  it("protects held work when deleting its parent list", async () => {
    const { t, owner, listId, runId, task } = await assignment();
    const assignmentId = (await t.run((ctx) => ctx.db.get(runId)))!
      .executionAssignmentId!;
    await t.mutation(internal.executionEffects.begin, {
      assignmentId,
      generation: 1,
      apiKey: BACKEND_KEY,
      action: "publish",
      receiver: "fixture",
      revision: 0,
      content: "report",
    });
    await expect(owner.mutation(api.lists.remove, { listId })).rejects.toThrow(
      /unresolved/i,
    );
    expect((await task())?.executionHoldId).toBeDefined();
  });
});

describe("alternative paths", () => {
  it("gives a directly reclaimed failed task a new generation without an extra wake", async () => {
    const { t, runId, claim, start, finish } = await assignment();
    await t.mutation(api.agentApi.finishRun, {
      apiKey: BACKEND_KEY,
      runId,
      status: "failed",
    });
    const next = await start();
    await finish(next);
    const attempts = await t.run((ctx) =>
      ctx.db.query("executionAssignments").collect(),
    );
    expect(attempts.map((a) => a.generation)).toEqual([1, 2]);
    expect(attempts[1].runId).toBe(next);
    expect(
      await t.run((ctx) => ctx.db.query("agentPingDeliveries").collect()),
    ).toHaveLength(1);
    await expect(
      t.mutation(api.agentApi.completeTask, { ...claim, runId }),
    ).rejects.toThrow(/run/i);
    expect(
      (await t.mutation(api.agentApi.completeTask, { ...claim, runId: next }))
        .applied,
    ).toBe(true);
  });

  it("keeps status rules behind the human approval gate", async () => {
    const { owner, listId, statusId } = await assignment();
    await owner.mutation(api.listAutomations.create, {
      listId,
      trigger: "task_created",
      action: { kind: "set_status", statusId },
    });
    const taskId = await owner.mutation(api.tasks.create, {
      listId,
      title: "Consent",
      requiresApproval: true,
    });
    expect((await owner.query(api.tasks.get, { taskId }))?.statusId).not.toBe(
      statusId,
    );
    const eligible = await owner.mutation(api.tasks.create, {
      listId,
      title: "Ordinary",
    });
    expect(
      (await owner.query(api.tasks.get, { taskId: eligible }))?.statusId,
    ).toBe(statusId);
  });

  it("ignores an automation after the author loses access", async () => {
    const { t, owner, listId, statusId } = await assignment();
    const subject = "former";
    const membership = await t.run(async (ctx) => {
      const workspaceId = (await ctx.db.query("workspaces").first())!._id;
      return ctx.db.insert("memberships", {
        workspaceId,
        userClerkId: subject,
        role: "member",
        joinedAt: Date.now(),
      });
    });
    await t.withIdentity({ subject }).mutation(api.listAutomations.create, {
      listId,
      trigger: "task_created",
      action: { kind: "set_status", statusId },
    });
    await t.run((ctx) => ctx.db.delete(membership));
    const taskId = await owner.mutation(api.tasks.create, {
      listId,
      title: "Current",
    });
    expect((await owner.query(api.tasks.get, { taskId }))?.statusId).not.toBe(
      statusId,
    );
  });

  it("refuses a board move while recovery is pending", async () => {
    const { t, owner, listId, statusId, taskId, task } = await assignment();
    const row = await t.run((ctx) =>
      ctx.db.query("executionHandoffs").unique(),
    );
    await t.mutation(internal.executionRecovery.request, {
      workspaceId: row!.workspaceId,
      handoffId: row!._id,
      generation: 1,
      requestId: "cancel",
      decision: "cancel",
    });
    await expect(
      owner.mutation(api.tasks.reorder, {
        listId,
        orderedIds: [taskId],
        statusId,
      }),
    ).rejects.toThrow(/held/i);
    expect((await task())?.statusId).not.toBe(statusId);
  });
});

describe("dispatch at the decision boundary", () => {
  it.each(["routing", "revision", "policy"] as const)(
    "demands another preview when %s changes",
    async (change) => {
      const { t, plan, backendId, qaId, owner } = await capacityFixture();
      const a = await plan("stale");
      const { previewId } = await a.preview();
      if (change === "routing") {
        await t.run(async (ctx) => {
          await ctx.db.patch(qaId, { capabilities: ["typescript"] });
          await ctx.db.patch(backendId, { status: "paused" });
        });
      }
      if (change === "revision")
        await t.run((ctx) => ctx.db.patch(a.planId, { contextRevision: 3 }));
      if (change === "policy") {
        const workspaceId = (await t.run((ctx) => ctx.db.get(a.planId)))!
          .workspaceId;
        await owner.mutation(api.executionPolicy.update, {
          workspaceId,
          mode: "supervised",
          maxPlanTasks: 20,
          maxTasksPerWave: 5,
          dailyTaskLimit: 40,
        });
      }
      const send = (id: string) =>
        t.mutation(api.agentApi.dispatchExecutionWave, {
          planId: a.planId,
          apiKey: PLANNER_KEY,
          idempotencyKey: "preview",
          previewId: id,
        });
      await expect(send(previewId)).rejects.toThrow(/preview/i);
      expect(
        await t.run((ctx) => ctx.db.query("executionWaves").collect()),
      ).toHaveLength(0);
      const next = (await a.preview()).previewId;
      expect(next).not.toBe(previewId);
      const accepted = await send(next);
      expect(accepted.assignments).toHaveLength(1);
      expect((await send(next)).replayed).toBe(true);
    },
  );
  it("writes no reservations, handoffs or wakes when a worker loses budget", async () => {
    const { t, plan, backendId } = await capacityFixture();
    const a = await plan("spend");
    expect((await a.preview()).recommendations).toHaveLength(1);
    await t.run((ctx) => ctx.db.patch(backendId, { dailySpendUsdLimit: 0 }));
    await expect(a.dispatch()).rejects.toThrow(/spend/i);
    await t.run(async (ctx) => {
      for (const table of [
        "executionWaves",
        "executionAssignments",
        "executionHandoffs",
        "agentPingDeliveries",
      ] as const)
        expect(await ctx.db.query(table).first()).toBeNull();
    });
  });
});
