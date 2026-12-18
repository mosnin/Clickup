import { fork } from "node:child_process";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { internal, api } from "../convex/_generated/api";
import {
  capacityFixture,
  acknowledgePlanTask,
  BACKEND_KEY,
} from "./support/dispatch";

type Ticket = {
  workspaceId: string;
  receiver: string;
  requestDigest: string;
  actionKey: string;
  sequence: number;
};
type Proof = Ticket & {
  reference: string;
  verdict: "confirmed" | "absent";
  invalidatedSequence?: number;
};
type Message =
  | { op: "begin"; payload?: number }
  | { op: "sweep" }
  | { op: "apply"; payload: Ticket }
  | { op: "lookup"; payload: Ticket }
  | { op: "observe"; payload: Proof };

// Kill only the disposable process we created. The database and simulated
// receiver outlive it. The supervisor restarts with no worker memory.
async function launch(
  mode: "initial" | "resume",
  handle: (m: Message) => Promise<unknown>,
  stop?: Message["op"],
) {
  const child = fork(resolve("tests/support/recovery-worker.mjs"), [mode], {
    execArgv: [],
    env: { NODE_ENV: "test" },
    stdio: ["ignore", "ignore", "pipe", "ipc"],
  });
  let errors = "";
  child.stderr?.on("data", (chunk) => {
    errors += chunk.toString();
  });
  return new Promise<void>((done, fail) => {
    let stopped = false;
    const timeout = setTimeout(() => {
      child.kill("SIGKILL");
      fail(new Error("Recovery worker timeout"));
    }, 10000);
    child.on("error", fail);
    child.on("message", async (m: Message) => {
      try {
        const reply = await handle(m);
        if (stop === m.op) {
          stopped = true;
          child.kill("SIGKILL");
          return;
        }
        child.send({ value: reply ?? null });
      } catch (error) {
        child.kill("SIGKILL");
        fail(error);
      }
    });
    child.once("exit", (code, signal) => {
      clearTimeout(timeout);
      if (stop ? stopped && signal === "SIGKILL" : code === 0) done();
      else
        fail(
          new Error(
            "Unexpected worker exit " +
              code +
              " " +
              signal +
              " " +
              errors.slice(0, 300),
          ),
        );
    });
  });
}

async function scenario() {
  const { t, plan } = await capacityFixture();
  const a = await plan("restart");
  await a.dispatch();
  const claim = { apiKey: BACKEND_KEY, taskId: a.taskId };
  await acknowledgePlanTask(t, BACKEND_KEY, a.taskId);
  await t.mutation(api.agentApi.claimTask, claim);
  const runId = await t.mutation(api.agentApi.startRun, {
    ...claim,
    title: "Publish",
  });
  const assignmentId = (await t.run((ctx) => ctx.db.get(runId)))!
    .executionAssignmentId!;
  const { generation, workspaceId } = (await t.run((ctx) =>
    ctx.db.get(assignmentId),
  ))!;
  const fx = internal.executionEffects;
  const applied: string[] = [];
  const blocked = new Set<number>();
  const sends: string[] = [];
  let available = true;
  const handle = async (m: Message) => {
    if (m.op === "begin") {
      const { effect, shouldSend } = await t.mutation(fx.begin, {
        apiKey: BACKEND_KEY,
        generation: generation!,
        assignmentId,
        revision: 0,
        action: "publish",
        receiver: "fixture",
        content: "one document",
        retryAbsentSequence: m.payload,
      });
      const { actionKey, receiver, sequence, requestDigest } = effect;
      return {
        shouldSend,
        effect: { workspaceId, actionKey, receiver, sequence, requestDigest },
      };
    }
    if (m.op === "sweep")
      return (
        await t.mutation(internal.executionRecovery.sweep, { workspaceId })
      ).lookups;
    const p = m.payload;
    if (p.workspaceId !== workspaceId) throw Error("Wrong scope");
    if (m.op === "apply") {
      if (blocked.has(p.sequence)) throw Error("Invalidated send");
      sends.push(p.actionKey);
      // No automatic deduplication here. Count every receiver action.
      applied.push(p.actionKey);
      return { verdict: "confirmed", reference: "accepted" };
    }
    if (m.op === "lookup") {
      if (!available) return null;
      if (applied.includes(p.actionKey))
        return { verdict: "confirmed", reference: "accepted" };
      blocked.add(p.sequence);
      return {
        verdict: "absent",
        reference: "invalidated",
        invalidatedSequence: p.sequence,
      };
    }
    return t.mutation(fx.observe, { ...m.payload, workspaceId });
  };
  const state = () =>
    t.run(async (ctx) => ({
      row: await ctx.db.query("executionEffects").unique(),
      events: (await ctx.db.query("executionEffectEvents").collect()).map(
        (x) => x.event,
      ),
      held: !!(await ctx.db.get(a.taskId))?.executionHoldId,
    }));
  return {
    handle,
    cancel: async () => {
      const handoff = await t.run((ctx) =>
        ctx.db.query("executionHandoffs").unique(),
      );
      await t.mutation(internal.executionRecovery.request, {
        workspaceId,
        handoffId: handoff!._id,
        generation: generation!,
        requestId: "stop",
        decision: "cancel",
      });
    },
    state,
    applied,
    sends,
    blocked,
    offline: (value: boolean) => {
      available = !value;
    },
  };
}

describe("receipt worker process interruption", () => {
  it("retires a pending retry on cancellation without applying the invalidated action", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const f = await scenario();
      await launch("initial", f.handle, "begin");
      vi.setSystemTime(Date.now() + 61000);
      await launch("resume", f.handle, "observe");
      await f.cancel();
      vi.setSystemTime(Date.now() + 61000);
      await launch("resume", f.handle);
      const { row, held, events } = await f.state();
      expect(row?.state).toBe("absent");
      expect(row?.nextCheckAt).toBeUndefined();
      expect(held).toBe(false);
      expect(events).toEqual(["intended", "unknown", "absent"]);
      expect(f.sends).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });
  it.each([
    "begin",
    "apply",
    "sweep",
    "lookup",
    "observe",
    "offline",
    "invalidation",
  ] as const)(
    "preserves one business action and one settlement across %s",
    async (point) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        const f = await scenario();
        const advance = () => vi.setSystemTime(Date.now() + 61000);
        await launch(
          "initial",
          f.handle,
          point === "invalidation"
            ? "begin"
            : point === "begin" || point === "observe"
              ? point
              : "apply",
        );
        expect((await f.state()).held).toBe(point !== "observe");
        advance();
        if (point === "sweep" || point === "lookup") {
          await launch("resume", f.handle, point);
          expect((await f.state()).held).toBe(true);
          advance();
        }
        if (point === "invalidation") {
          await launch("resume", f.handle, "observe");
          expect((await f.state()).row?.state).toBe("absent");
          expect((await f.state()).held).toBe(true);
          advance();
        }
        if (point === "offline") {
          f.offline(true);
          await launch("resume", f.handle);
          expect((await f.state()).row?.state).toBe("unknown");
          expect((await f.state()).held).toBe(true);
          f.offline(false);
          advance();
        }
        await launch("resume", f.handle);
        advance();
        await launch("resume", f.handle);
        const { row, held, events } = await f.state();
        expect(held).toBe(false);
        expect(row?.state).toBe("settled");
        expect(f.sends).toEqual([row?.actionKey]);
        expect(f.applied).toHaveLength(1);
        expect(events.filter((e) => e === "settled")).toHaveLength(1);
        expect(f.blocked.size).toBe(
          point === "begin" || point === "invalidation" ? 1 : 0,
        );
        expect(row?.sequence).toBe(
          point === "begin" || point === "invalidation" ? 2 : 1,
        );
      } finally {
        vi.useRealTimers();
      }
    },
  );
});
