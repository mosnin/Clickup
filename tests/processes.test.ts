import { describe, expect, it } from "vitest";
import { convexTest } from "convex-test";
import schema from "../convex/schema";
import { api } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { sha256Hex } from "../convex/_agentAuth";
import { buildEnvelope } from "../convex/_admetosBus";
import {
  MAX_STEPS,
  instanceProgress,
  normalizeSource,
  normalizeSteps,
  runState,
} from "../src/lib/process";

// Processes as objects: a definition is ordered steps, a run makes each step
// an ordinary task through createTaskCore, order is a dependency, and a
// step's gate is an ordinary gate. The promises held here: a run is made of
// the same tasks and gates as everything else (so an agent cannot complete
// a gated step), the last step finishing finishes the run exactly once, a
// cancel never reads as a completion, and a Pipes source is a link only.

const modules = import.meta.glob("../convex/**/*.*s");
const ALICE = { subject: "user_alice" };
const BOB = { subject: "user_bob" };
const PIPES = "urn:admetos:pipes:system:sys_close";

const SIGN_OFF = {
  title: "Sign-off",
  criteria: [{ id: "review", kind: "approvals", min: 1, excludeAuthor: false, label: "Review" }],
};

async function setup() {
  const t = convexTest(schema, modules);
  const ids = await t.run(async (ctx) => {
    const now = Date.now();
    const workspaceId = await ctx.db.insert("workspaces", {
      name: "Team",
      slug: "team",
      ownerClerkId: ALICE.subject,
      createdAt: now,
    });
    for (const who of [ALICE.subject, BOB.subject]) {
      await ctx.db.insert("memberships", {
        workspaceId,
        userClerkId: who,
        role: who === ALICE.subject ? "owner" : "member",
        joinedAt: now,
      });
    }
    const spaceId = await ctx.db.insert("spaces", {
      name: "HQ",
      parentType: "workspace",
      parentId: workspaceId,
      position: 0,
      createdAt: now,
    });
    const listId = await ctx.db.insert("lists", {
      name: "Finance",
      parentType: "space",
      parentId: spaceId,
      position: 0,
      createdAt: now,
    });
    const todo = await ctx.db.insert("listStatuses", {
      listId, name: "To Do", color: "#aaa", category: "open", position: 0, createdAt: now,
    });
    const done = await ctx.db.insert("listStatuses", {
      listId, name: "Done", color: "#0f0", category: "complete", position: 1, createdAt: now,
    });
    const closed = await ctx.db.insert("listStatuses", {
      listId, name: "Closed", color: "#999", category: "closed", position: 2, createdAt: now,
    });
    const agentId = await ctx.db.insert("agents", {
      name: "Clerk",
      parentType: "workspace",
      parentId: workspaceId,
      status: "active",
      createdByClerkId: ALICE.subject,
      createdAt: now,
    });
    const apiKey = "cua_test_key_processes";
    await ctx.db.insert("agentKeys", {
      agentId,
      keyHash: sha256Hex(apiKey),
      keyPrefix: apiKey.slice(0, 12),
      createdAt: now,
    });
    return { workspaceId, listId, todo, done, closed, agentId, apiKey };
  });
  return { t, alice: t.withIdentity(ALICE), bob: t.withIdentity(BOB), ...ids };
}

type Setup = Awaited<ReturnType<typeof setup>>;

async function events(t: Setup["t"], prefix: string) {
  return await t.run(async (ctx) =>
    (await ctx.db.query("events").collect()).filter((e) => e.type.startsWith(prefix)),
  );
}

describe("the rules", () => {
  it("refuses a definition it cannot read rather than repairing it", () => {
    expect(normalizeSteps([])).toMatchObject({ ok: false });
    expect(normalizeSteps([{ title: "  " }])).toMatchObject({ ok: false, reason: "Step 1 needs a title." });
    expect(normalizeSteps(Array.from({ length: MAX_STEPS + 1 }, () => ({ title: "x" })))).toMatchObject({ ok: false });
    expect(normalizeSteps([{ title: "A", gate: { title: "G", criteria: [] } }])).toMatchObject({ ok: false });
  });

  it("makes every step's gate one people decide", () => {
    const r = normalizeSteps([{ title: "A", gate: { ...SIGN_OFF, decider: "auto" } }]);
    expect(r.ok && r.value[0].gate?.decider).toBe("people");
  });

  it("takes only a Pipes system as a source", () => {
    expect(normalizeSource(PIPES, "4")).toEqual({ ok: true, value: { urn: PIPES, version: "4" } });
    expect(normalizeSource(undefined, undefined)).toEqual({ ok: true, value: null });
    expect(normalizeSource("urn:admetos:operate:task:t1", undefined)).toMatchObject({ ok: false });
    expect(normalizeSource("https://pipes.example/sys", undefined)).toMatchObject({ ok: false });
    expect(normalizeSource(undefined, "4")).toMatchObject({ ok: false });
  });

  it("counts closed and deleted steps as out of the way", () => {
    expect(instanceProgress(["complete", "closed", undefined])).toEqual({ done: 3, total: 3, finished: true });
    expect(instanceProgress(["complete", "open"])).toEqual({ done: 1, total: 2, finished: false });
    expect(runState("completed")).toBe("succeeded");
  });
});

describe("a run", () => {
  async function started(s: Setup) {
    const processId = await s.alice.mutation(api.processes.create, {
      listId: s.listId,
      name: "Month-end close",
      steps: [{ title: "Reconcile accounts" }, { title: "Close the books", gate: SIGN_OFF }],
      sourceUrn: PIPES,
      sourceVersion: "4",
    });
    const instanceId = await s.alice.mutation(api.processes.start, { processId, title: "December close" });
    const run = await s.alice.query(api.processes.getRun, { instanceId });
    return { processId, instanceId, run, first: run.steps[0].taskId, second: run.steps[1].taskId };
  }

  it("makes each step an ordinary task, in order, with the step's gate on its way to done", async () => {
    const s = await setup();
    const { run, first, second, processId } = await started(s);
    expect(run).toMatchObject({ title: "December close", status: "running", done: 0, total: 2, sourceUrn: PIPES, sourceVersion: "4" });
    const [a, b] = await s.t.run(async (ctx) => [await ctx.db.get(first), await ctx.db.get(second)]);
    expect(a!.statusId).toBe(s.todo);
    expect(b!.blockedByTaskIds).toEqual([first]);
    expect(b!.processInstanceId).toBe(run.instanceId);
    const gates = await s.alice.query(api.gates.forTask, { taskId: second });
    expect(gates.map((g) => [g.statusName, g.title, g.decider])).toEqual([["Done", "Sign-off", "people"]]);
    expect(await s.alice.query(api.gates.forTask, { taskId: first })).toEqual([]);
    const runEvents = await events(s.t, "process_instance.");
    expect(runEvents.map((e) => [e.type, e.entityId, (e.payload as { processId: string }).processId])).toEqual([
      ["process_instance.started", run.instanceId, processId],
    ]);
    // task.created fired for each step through the one core.
    expect((await events(s.t, "task.created")).length).toBe(2);
  });

  it("holds an agent at a step's gate and finishes the run once, when the last step does", async () => {
    const s = await setup();
    const { instanceId, first, second } = await started(s);
    // Order is the dependency completion already enforces.
    await expect(
      s.alice.mutation(api.tasks.update, { taskId: second, statusId: s.done }),
    ).rejects.toThrow(/blocked by incomplete/);
    await s.alice.mutation(api.tasks.update, { taskId: first, statusId: s.done });
    expect((await s.alice.query(api.processes.getRun, { instanceId })).status).toBe("running");
    // The gate is an ordinary gate: an agent cannot pass it.
    await expect(
      s.t.mutation(api.agentApi.updateTask, { apiKey: s.apiKey, taskId: second, statusId: s.done }),
    ).rejects.toThrow(/Sign-off needs/);
    await s.bob.mutation(api.gates.vote, { taskId: second, statusId: s.done, criterionId: "review", result: "pass" });
    await s.alice.mutation(api.tasks.update, { taskId: second, statusId: s.done });
    const run = await s.alice.query(api.processes.getRun, { instanceId });
    expect(run).toMatchObject({ status: "completed", done: 2, total: 2 });
    const done = (await events(s.t, "process_instance.")).filter((e) => e.type === "process_instance.completed");
    expect(done).toHaveLength(1);
    expect(done[0]).toMatchObject({ actorType: "user", actorId: ALICE.subject, entityId: instanceId });
  });

  it("refuses to delete a definition while a run is in progress, and keeps past runs", async () => {
    const s = await setup();
    const { processId, instanceId } = await started(s);
    await expect(s.alice.mutation(api.processes.remove, { processId })).rejects.toThrow(/in progress/);
    await s.alice.mutation(api.processes.cancelRun, { instanceId });
    await s.alice.mutation(api.processes.remove, { processId });
    expect((await s.alice.query(api.processes.getRun, { instanceId })).status).toBe("canceled");
  });

  it("finishes when its last open step is deleted, so the definition can go", async () => {
    const s = await setup();
    const { processId, instanceId, first, second } = await started(s);
    await s.alice.mutation(api.tasks.update, { taskId: first, statusId: s.done });
    await s.alice.mutation(api.tasks.remove, { taskId: second });
    expect((await s.alice.query(api.processes.getRun, { instanceId })).status).toBe("completed");
    expect((await events(s.t, "process_instance.completed")).length).toBe(1);
    await s.alice.mutation(api.processes.remove, { processId });
  });

  it("refuses to stop a run whose open steps have no closed status to go to", async () => {
    const s = await setup();
    const { instanceId } = await started(s);
    await s.t.run(async (ctx) => ctx.db.delete(s.closed));
    await expect(s.alice.mutation(api.processes.cancelRun, { instanceId })).rejects.toThrow(/no closed status/);
    expect((await s.alice.query(api.processes.getRun, { instanceId })).status).toBe("running");
  });

  it("holds a step's sign-off on every finished column, not only the one it sits on", async () => {
    const s = await setup();
    const shipped = await s.t.run(async (ctx) =>
      ctx.db.insert("listStatuses", {
        listId: s.listId, name: "Shipped", color: "#0f0", category: "complete", position: 3, createdAt: Date.now(),
      }),
    );
    const { second, first } = await started(s);
    await s.alice.mutation(api.tasks.update, { taskId: first, statusId: s.done });
    // The second finished column has no gate of its own; the step's does.
    await expect(
      s.t.mutation(api.agentApi.updateTask, { apiKey: s.apiKey, taskId: second, statusId: shipped }),
    ).rejects.toThrow(/Sign-off needs/);
    await expect(
      s.alice.mutation(api.tasks.update, { taskId: second, statusId: shipped }),
    ).rejects.toThrow(/Sign-off needs/);
    await s.bob.mutation(api.gates.vote, { taskId: second, statusId: s.done, criterionId: "review", result: "pass" });
    // Ready, and a machine still cannot be the one to decide it.
    await expect(
      s.t.mutation(api.agentApi.updateTask, { apiKey: s.apiKey, taskId: second, statusId: shipped }),
    ).rejects.toThrow();
    await s.alice.mutation(api.tasks.update, { taskId: second, statusId: shipped });
    const task = await s.t.run(async (ctx) => ctx.db.get(second));
    expect(task!.statusId).toBe(shipped);
  });

  it("refuses to start a gated run where no column can hold its sign-offs", async () => {
    const s = await setup();
    const processId = await s.alice.mutation(api.processes.create, {
      listId: s.listId,
      name: "Month-end close",
      steps: [{ title: "Reconcile accounts" }, { title: "Close the books", gate: SIGN_OFF }],
    });
    await s.t.run(async (ctx) => ctx.db.delete(s.done));
    await expect(s.alice.mutation(api.processes.start, { processId })).rejects.toThrow(/no complete status/);
    expect(await s.t.run(async (ctx) => (await ctx.db.query("processInstances").collect()).length)).toBe(0);
    // A run with no gated steps does not need one.
    const plain = await s.alice.mutation(api.processes.create, {
      listId: s.listId,
      name: "Tidy",
      steps: [{ title: "Sweep" }],
    });
    await s.alice.mutation(api.processes.start, { processId: plain });
  });

  describe("finishes on every path that can make its last step done", () => {
    async function plain(s: Setup) {
      const processId = await s.alice.mutation(api.processes.create, {
        listId: s.listId,
        name: "Tidy",
        steps: [{ title: "Sweep" }, { title: "Mop" }],
      });
      const instanceId = await s.alice.mutation(api.processes.start, { processId });
      const run = await s.alice.query(api.processes.getRun, { instanceId });
      return { instanceId, first: run.steps[0].taskId, second: run.steps[1].taskId };
    }
    const status = async (s: Setup, instanceId: Id<"processInstances">) =>
      (await s.alice.query(api.processes.getRun, { instanceId })).status;
    const completions = async (s: Setup) => (await events(s.t, "process_instance.completed")).length;

    it("at start, when its steps are born done", async () => {
      const s = await setup();
      // A list whose first column is a finished one: every new task lands done.
      await s.t.run(async (ctx) => ctx.db.delete(s.todo));
      const { instanceId } = await plain(s);
      expect(await status(s, instanceId)).toBe("completed");
      expect((await events(s.t, "process_instance.")).map((e) => e.type)).toEqual([
        "process_instance.started",
        "process_instance.completed",
      ]);
    });

    it("when the last step is closed rather than completed", async () => {
      const s = await setup();
      const { instanceId, first, second } = await plain(s);
      await s.alice.mutation(api.tasks.update, { taskId: first, statusId: s.done });
      await s.alice.mutation(api.tasks.update, { taskId: second, statusId: s.closed });
      expect(await status(s, instanceId)).toBe("completed");
      expect(await completions(s)).toBe(1);
    });

    it("when the last step's column is recategorised as finished", async () => {
      const s = await setup();
      const { instanceId, first } = await plain(s);
      await s.alice.mutation(api.tasks.update, { taskId: first, statusId: s.done });
      await s.alice.mutation(api.listStatuses.update, { statusId: s.todo, category: "complete" });
      expect(await status(s, instanceId)).toBe("completed");
      expect(await completions(s)).toBe(1);
    });

    it("when the last step's column is removed into a finished one", async () => {
      const s = await setup();
      const { instanceId, first } = await plain(s);
      await s.alice.mutation(api.tasks.update, { taskId: first, statusId: s.done });
      await s.alice.mutation(api.listStatuses.remove, { statusId: s.todo, replaceWithId: s.done });
      expect(await status(s, instanceId)).toBe("completed");
      expect(await completions(s)).toBe(1);
    });
  });

  it("refuses a stranger", async () => {
    const s = await setup();
    const { processId } = await started(s);
    const eve = s.t.withIdentity({ subject: "user_eve" });
    await expect(eve.query(api.processes.get, { processId })).rejects.toThrow();
    await expect(eve.mutation(api.processes.start, { processId })).rejects.toThrow();
  });
});

describe("a step's sign-off on every path that can set its status", () => {
  // One gated step, so the run finishing means the step counted as done.
  // Every path that can put a task in a finished column is listed here; each
  // must leave the step unfinished (and the run running) until a person
  // signs it off. Board drag and the agent API go through updateTaskCore, so
  // they are the update rows; steps carry no recurrence.
  async function gatedRun(s: Setup, automation = false) {
    const shipped = await s.t.run(async (ctx) => {
      const id = await ctx.db.insert("listStatuses", {
        listId: s.listId, name: "Shipped", color: "#0f0", category: "complete", position: 3, createdAt: Date.now(),
      });
      if (!automation) return id;
      await ctx.db.insert("listAutomations", {
        listId: s.listId, trigger: "task_created", action: { kind: "set_status", statusId: id },
        enabled: true, createdAt: Date.now(),
      });
      return id;
    });
    const processId = await s.alice.mutation(api.processes.create, {
      listId: s.listId,
      name: "Sign and ship",
      steps: [{ title: "Ship it", gate: SIGN_OFF }],
    });
    const instanceId = await s.alice.mutation(api.processes.start, { processId });
    const run = await s.alice.query(api.processes.getRun, { instanceId });
    return { shipped, instanceId, step: run.steps[0].taskId as Id<"tasks"> };
  }
  const runStatus = async (s: Setup, instanceId: Id<"processInstances">) =>
    (await s.alice.query(api.processes.getRun, { instanceId })).status;

  const PATHS: { name: string; act: (s: Setup, r: Awaited<ReturnType<typeof gatedRun>>) => Promise<unknown>; refused?: boolean; automation?: boolean }[] = [
    { name: "agent moves it into the sign-off column", refused: true,
      act: (s, r) => s.t.mutation(api.agentApi.updateTask, { apiKey: s.apiKey, taskId: r.step, statusId: s.done }) },
    { name: "agent moves it into another finished column", refused: true,
      act: (s, r) => s.t.mutation(api.agentApi.updateTask, { apiKey: s.apiKey, taskId: r.step, statusId: r.shipped }) },
    { name: "person drags it into another finished column before sign-off", refused: true,
      act: (s, r) => s.alice.mutation(api.tasks.update, { taskId: r.step, statusId: r.shipped }) },
    { name: "a creation automation moves it into another finished column", automation: true,
      act: async () => undefined },
    { name: "its column is recategorised as finished",
      act: (s) => s.alice.mutation(api.listStatuses.update, { statusId: s.todo, category: "complete" }) },
    { name: "its column is removed into a finished one",
      act: (s, r) => s.alice.mutation(api.listStatuses.remove, { statusId: s.todo, replaceWithId: r.shipped }) },
  ];

  for (const path of PATHS) {
    it(`does not finish the run when ${path.name}`, async () => {
      const s = await setup();
      const r = await gatedRun(s, path.automation);
      const attempt = path.act(s, r);
      if (path.refused) await expect(attempt).rejects.toThrow();
      else await attempt;
      expect(await runStatus(s, r.instanceId)).toBe("running");
      expect((await events(s.t, "process_instance.completed")).length).toBe(0);
    });
  }

  it("finishes when a person decides Go on a step a column removal left in its sign-off column", async () => {
    const s = await setup();
    const r = await gatedRun(s);
    await s.alice.mutation(api.listStatuses.remove, { statusId: s.todo, replaceWithId: s.done });
    expect(await runStatus(s, r.instanceId)).toBe("running");
    await s.bob.mutation(api.gates.vote, { taskId: r.step, statusId: s.done, criterionId: "review", result: "pass" });
    // Already in the column, so deciding does not move it: the verdict
    // itself has to finish the run.
    await s.alice.mutation(api.gates.decide, { taskId: r.step, statusId: s.done, verdict: "go" });
    expect(await runStatus(s, r.instanceId)).toBe("completed");
    expect((await events(s.t, "process_instance.completed")).length).toBe(1);
  });

  it("will not take a step's sign-off down", async () => {
    const s = await setup();
    const r = await gatedRun(s);
    const [gate] = await s.alice.query(api.gates.forTask, { taskId: r.step });
    await expect(s.alice.mutation(api.gates.withdraw, { gateId: gate.gateId as Id<"gates"> })).rejects.toThrow(/sign-off/);
  });

  it("finishes once a person signs it off, into whichever finished column", async () => {
    const s = await setup();
    const r = await gatedRun(s);
    await s.bob.mutation(api.gates.vote, { taskId: r.step, statusId: s.done, criterionId: "review", result: "pass" });
    await s.alice.mutation(api.tasks.update, { taskId: r.step, statusId: r.shipped });
    expect(await runStatus(s, r.instanceId)).toBe("completed");
    expect((await events(s.t, "process_instance.completed")).length).toBe(1);
  });

  it("finishes a step a rule or a column change left in a finished column once it is signed off", async () => {
    const s = await setup();
    const r = await gatedRun(s);
    await s.alice.mutation(api.listStatuses.update, { statusId: s.todo, category: "complete" });
    expect((await s.alice.query(api.processes.getRun, { instanceId: r.instanceId })).steps[0].category).toBe("awaiting_sign_off");
    await s.bob.mutation(api.gates.vote, { taskId: r.step, statusId: s.done, criterionId: "review", result: "pass" });
    await s.alice.mutation(api.tasks.update, { taskId: r.step, statusId: s.done });
    expect(await runStatus(s, r.instanceId)).toBe("completed");
  });
});

describe("an agent", () => {
  it("defines, starts and cancels a run through the same cores, and a cancel never reads as done", async () => {
    const s = await setup();
    const processId = await s.t.mutation(api.agentApi.createProcess, {
      apiKey: s.apiKey,
      listId: s.listId,
      name: "Vendor review",
      steps: [{ title: "Collect invoices" }, { title: "Review spend" }],
    });
    const instanceId = await s.t.mutation(api.agentApi.startProcess, {
      apiKey: s.apiKey,
      processId,
      title: "Week 50",
    });
    const before = await s.t.query(api.agentApi.getProcessInstance, { apiKey: s.apiKey, instanceId });
    expect(before).toMatchObject({ status: "running", total: 2 });
    const tasks = await s.t.run(async (ctx) =>
      Promise.all(before.steps.map((st) => ctx.db.get(st.taskId as Id<"tasks">))),
    );
    expect(tasks.every((t) => t!.createdByClerkId === s.agentId)).toBe(true);

    const after = await s.t.mutation(api.agentApi.cancelProcessInstance, { apiKey: s.apiKey, instanceId });
    expect(after.status).toBe("canceled");
    const [cancel] = await events(s.t, "process_instance.canceled");
    expect(await buildEnvelope(cancel!, "org_1")).toMatchObject({
      type: "com.admetos.operate.process_instance.canceled",
      data: { schemaVersion: 1, instanceId, object: { is: "run", state: "canceled" } },
    });
    expect(after.steps.map((st) => st.category)).toEqual(["closed", "closed"]);
    expect((await events(s.t, "process_instance.")).map((e) => e.type)).toEqual([
      "process_instance.started",
      "process_instance.canceled",
    ]);
    await expect(
      s.t.mutation(api.agentApi.cancelProcessInstance, { apiKey: s.apiKey, instanceId }),
    ).rejects.toThrow(/already canceled/);
  });

  it("is refused a list outside its allow-list, and a source that is not Pipes", async () => {
    const s = await setup();
    await s.t.run(async (ctx) => ctx.db.patch(s.agentId, { allowedListIds: [] }));
    await expect(
      s.t.mutation(api.agentApi.createProcess, {
        apiKey: s.apiKey,
        listId: s.listId,
        name: "X",
        steps: [{ title: "A" }],
      }),
    ).rejects.toThrow(/allow-list/);
    await s.t.run(async (ctx) => ctx.db.patch(s.agentId, { allowedListIds: undefined }));
    await expect(
      s.t.mutation(api.agentApi.createProcess, {
        apiKey: s.apiKey,
        listId: s.listId,
        name: "X",
        steps: [{ title: "A" }],
        sourceUrn: "urn:admetos:operate:task:t1",
      }),
    ).rejects.toThrow(/Pipes system/);
  });
});

describe("on the bus", () => {
  it("publishes a run as a run card, part of its process, from its Pipes system", async () => {
    const s = await setup();
    const processId = await s.alice.mutation(api.processes.create, {
      listId: s.listId,
      name: "Month-end close",
      steps: [{ title: "Reconcile" }],
      sourceUrn: PIPES,
      sourceVersion: "4",
    });
    const instanceId = await s.alice.mutation(api.processes.start, { processId });
    const task = (await s.alice.query(api.processes.getRun, { instanceId })).steps[0].taskId;
    await s.alice.mutation(api.tasks.update, { taskId: task as Id<"tasks">, statusId: s.done });
    const rows = await events(s.t, "process_instance.");
    const [startedEnv, completedEnv] = await Promise.all(rows.map((r) => buildEnvelope(r, "org_1")));
    expect(startedEnv).toMatchObject({
      type: "com.admetos.operate.process_instance.started",
      subject: `urn:admetos:operate:process_instance:${instanceId}`,
      data: {
        instanceId,
        processId,
        steps: 1,
        sourceVersion: "4",
        object: { is: "run", title: "Month-end close", state: "running" },
        links: [
          { rel: "part_of", urn: `urn:admetos:operate:process:${processId}`, is: "document" },
          { rel: "from", urn: PIPES },
        ],
      },
    });
    expect(completedEnv).toMatchObject({
      type: "com.admetos.operate.process_instance.completed",
      data: { object: { is: "run", state: "succeeded" } },
    });
  });
});
