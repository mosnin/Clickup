import { describe, expect, it } from "vitest";
import { api, internal } from "../convex/_generated/api";
import {
  capacityFixture,
  BACKEND_KEY,
  acknowledgePlanTask,
} from "./support/dispatch";
import type { Id } from "../convex/_generated/dataModel";

const c = api.commitments;
async function fixture(count = 1) {
  const base = await capacityFixture();
  const { t, owner, plan } = base;
  const work = await plan("export", Array(count).fill("typescript"));
  const { workspaceId, spaceId } = (await t.run((ctx) =>
    ctx.db.get(work.planId),
  ))!;
  const reviewer = t.withIdentity({ subject: "reviewer" });
  const membership = await t.run((ctx) =>
    ctx.db.insert("memberships", {
      workspaceId,
      userClerkId: "reviewer",
      role: "member",
      joinedAt: Date.now(),
    }),
  );
  const requirement = (taskId: Id<"tasks">, i: number) => ({
    id: "check" + i,
    taskId,
    criterion: "Review export " + i,
    subjectRevision: "rev1",
    evidence: "Signed review",
    reviewerId: "reviewer",
  });
  const terms = {
    objective: "Verify the corrected export",
    ownerId: "dispatch_owner",
    deadline: Date.now() + 86400000,
    timeZone: "America/New_York",
    importance: "protected" as const,
    constraints: ["No external writes"],
    budget: { minor: 1500, currency: "USD" },
    horizonMs: 3600000,
    requirements: work.taskIds.map(requirement),
  };
  const source = { kind: "plan" as const, id: work.planId };
  const task = { kind: "task" as const, id: work.taskId };
  const create = { source, terms, requestId: "req1" };
  const enable = () =>
    owner.mutation(c.setEnabled, { workspaceId, enabled: true });
  return {
    ...base,
    ...work,
    workspaceId,
    spaceId,
    reviewer,
    membership,
    source,
    task,
    terms,
    create,
    enable,
  };
}
describe("existing work gains a commitment", () => {
  it.each(["plan", "task"] as const)(
    "preserves the %s, ordinary work and retry identity",
    async (kind) => {
      const f = await fixture();
      const args = { ...f.create, source: kind === "plan" ? f.source : f.task };
      const snapshots = () =>
        f.t.run(async (ctx) => [
          await ctx.db.get(f.planId),
          await ctx.db.get(f.taskId),
        ]);
      const before = await snapshots();
      await expect(f.owner.mutation(c.create, args)).rejects.toThrow(
        /disabled/i,
      );
      await f.enable();
      const [a, b] = await Promise.all([
        f.owner.mutation(c.create, args),
        f.owner.mutation(c.create, args),
      ]);
      expect(a.id).toEqual(b.id);
      expect(await snapshots()).toEqual(before);
      expect(await f.owner.query(c.get, { id: a.id })).toMatchObject({
        terms: f.terms,
        revision: 1,
        source: args.source,
      });
      await expect(
        f.owner.mutation(c.create, {
          ...args,
          terms: { ...f.terms, objective: "Different" },
        }),
      ).rejects.toThrow(/conflict/i);
      await expect(
        f.owner.mutation(c.create, { ...args, requestId: "another" }),
      ).rejects.toThrow(/attached/i);
    },
  );
  it.each([
    { objective: " " },
    { ownerId: "ghost" },
    { timeZone: "Invalid" },
    { horizonMs: 0 },
    { deadline: 1 },
    { budget: { minor: -1, currency: "USD" } },
    { budget: { minor: 1.5, currency: "USD" } },
    { requirements: [] },
  ])("rejects invalid terms %j", async (patch) => {
    const f = await fixture();
    await f.enable();
    await expect(
      f.owner.mutation(c.create, {
        ...f.create,
        terms: { ...f.terms, ...patch },
      }),
    ).rejects.toThrow();
  });
  it("bounds required work to the source and its authorized reviewers", async () => {
    const f = await fixture(2);
    await f.enable();
    const args = f.create;
    const [a, b] = args.terms.requirements;
    for (const requirements of [
      [a, a],
      [a, { ...b, reviewerId: args.terms.ownerId }],
      [a, { ...b, reviewerId: "removed" }],
    ]) {
      await expect(
        f.owner.mutation(c.create, {
          ...args,
          terms: { ...args.terms, requirements },
        }),
      ).rejects.toThrow();
    }
    await expect(
      f.owner.mutation(c.create, { ...args, source: f.task }),
    ).rejects.toThrow();
    await expect(f.reviewer.mutation(c.create, args)).rejects.toThrow();
    const { id } = await f.owner.mutation(c.create, args);
    await f.t.run((ctx) =>
      ctx.db.patch(f.spaceId, { private: true, memberClerkIds: [] }),
    );
    await expect(f.reviewer.query(c.get, { id })).rejects.toThrow();
    await expect(
      f.reviewer.mutation(c.setEnabled, {
        workspaceId: f.workspaceId,
        enabled: false,
      }),
    ).rejects.toThrow();
  });
});

describe("amendments and migration", () => {
  it("orders edits by revision, retains stable identities and prevents evidence resurrection", async () => {
    const f = await fixture(2);
    await f.enable();
    const { id } = await f.owner.mutation(c.create, f.create);
    const [a, b] = f.terms.requirements;
    const edit = (
      revision: number,
      requirements: typeof f.terms.requirements,
    ) => ({
      id,
      revision,
      terms: { ...f.terms, requirements },
      requestId: "edit" + revision,
      reason: "Owner amendment",
    });
    const reverse = edit(1, [b, a]);
    expect((await f.owner.mutation(c.amend, reverse)).affected).toEqual([]);
    expect((await f.owner.mutation(c.amend, reverse)).replayed).toBe(true);
    await expect(
      f.owner.mutation(c.amend, { ...reverse, reason: "Different" }),
    ).rejects.toThrow(/conflict/i);
    await expect(
      f.owner.mutation(c.amend, { ...reverse, requestId: "another" }),
    ).rejects.toThrow(/stale/i);
    expect((await f.owner.mutation(c.amend, edit(2, [b]))).affected).toEqual([
      a.id,
    ]);
    expect((await f.owner.mutation(c.amend, edit(3, [a, b]))).affected).toEqual(
      [a.id],
    );
    const versions = await f.owner.query(c.history, { id });
    expect(versions.map((x) => x.revision)).toEqual([4, 3, 2, 1]);
    expect(versions[0].epochs).toEqual([
      { id: a.id, since: 4 },
      { id: b.id, since: 1 },
    ]);
    expect(
      await f.t.run((ctx) => ctx.db.query("commitmentLinks").collect()),
    ).toHaveLength(2);
  });
  it("restores prior terms, resumes a partially applied link upgrade and preserves pending receipts and foreign work", async () => {
    const f = await fixture();
    await f.enable();
    const { id } = await f.owner.mutation(c.create, f.create);
    const direct = await f.owner.mutation(c.create, {
      ...f.create,
      source: f.task,
      requestId: "direct",
    });
    const other = await f.t.run(async (ctx) => {
      const workspaceId = await ctx.db.insert("workspaces", {
        name: "Other",
        slug: "other",
        createdAt: 1,
        ownerClerkId: "other",
      });
      const spaceId = await ctx.db.insert("spaces", {
        name: "Other",
        createdByClerkId: "other",
        parentType: "workspace",
        parentId: workspaceId,
        position: 0,
        createdAt: 1,
      });
      const listId = await ctx.db.insert("lists", {
        name: "Other",
        parentType: "space",
        parentId: spaceId,
        position: 0,
        createdAt: 1,
      });
      const statusId = await ctx.db.insert("listStatuses", {
        name: "Open",
        category: "open",
        color: "blue",
        listId,
        position: 0,
        createdAt: 1,
      });
      const taskId = await ctx.db.insert("tasks", {
        title: "Foreign",
        listId,
        statusId,
        assigneeClerkIds: [],
        createdByClerkId: "other",
        position: 0,
        createdAt: 1,
      });
      const { _id, _creationTime, ...record } = (await ctx.db.get(id))!;
      return ctx.db.insert("commitments", {
        ...record,
        spaceId,
        workspaceId,
        requestId: "foreign",
        source: { kind: "task", id: taskId },
        terms: {
          ...record.terms,
          ownerId: "other",
          requirements: [{ ...record.terms.requirements[0], taskId }],
        },
      });
    });
    await f.dispatch();
    const claim = { apiKey: BACKEND_KEY, taskId: f.taskId };
    await acknowledgePlanTask(f.t, BACKEND_KEY, f.taskId);
    await f.t.mutation(api.agentApi.claimTask, claim);
    const runId = await f.t.mutation(api.agentApi.startRun, {
      ...claim,
      title: "Review",
    });
    const assignmentId = (await f.t.run((ctx) => ctx.db.get(runId)))!
      .executionAssignmentId!;
    await f.t.mutation(internal.executionEffects.begin, {
      apiKey: BACKEND_KEY,
      generation: 1,
      assignmentId,
      revision: 0,
      action: "publish",
      receiver: "fake",
      content: "pending",
    });
    const baseline = () =>
      f.t.run(async (ctx) => [
        await ctx.db.get(f.taskId),
        await ctx.db.get(f.planId),
        await ctx.db.get(other),
        await ctx.db.get(f.membership),
        await ctx.db.query("executionEffects").collect(),
        await ctx.db.query("executionEffectEvents").collect(),
      ]);
    const before = await baseline();
    const backup = await f.owner.query(c.get, { id });
    await f.owner.mutation(c.setEnabled, {
      workspaceId: f.workspaceId,
      enabled: false,
    });
    await f.t.run(async (ctx) => {
      await ctx.db.patch(id, {
        terms: { ...backup.terms, objective: "corrupted" },
      });
      for (const link of await ctx.db.query("commitmentLinks").collect())
        await ctx.db.delete(link._id);
      const s = (await ctx.db.query("commitmentSettings").unique())!;
      await ctx.db.patch(s._id, { linkVersion: undefined });
      for (const r of await ctx.db.query("commitmentRevisions").collect())
        await ctx.db.delete(r._id);
    });
    const { _id, _creationTime, ...original } = JSON.parse(
      JSON.stringify(backup),
    );
    await f.t.run((ctx) => ctx.db.replace(id, original));
    expect(await f.reviewer.query(c.get, { id })).toEqual(backup);
    await expect(f.enable()).rejects.toThrow(/upgrade/i);
    const page = () =>
      f.t.mutation(internal.commitments.backfill, {
        workspaceId: f.workspaceId,
        limit: 1,
      });
    expect((await page()).done).toBe(false);
    await expect(f.enable()).rejects.toThrow(/upgrade/i);
    for (let i = 0; i < 4; i++) await page();
    await f.enable();
    expect(
      await f.t.run((ctx) => ctx.db.query("commitmentLinks").collect()),
    ).toHaveLength(2);
    expect(
      await f.t.run((ctx) => ctx.db.query("commitmentRevisions").collect()),
    ).toHaveLength(2);
    expect(
      (await f.owner.query(c.history, { id: direct.id }))[0].terms,
    ).toEqual(f.terms);
    await f.owner.mutation(c.setEnabled, {
      workspaceId: f.workspaceId,
      enabled: false,
    });
    await expect(
      f.owner.mutation(c.amend, {
        id,
        revision: 1,
        reason: "frozen",
        requestId: "no",
        terms: f.terms,
      }),
    ).rejects.toThrow(/disabled/i);
    expect(await f.owner.query(c.get, { id })).toEqual(backup);
    expect(await baseline()).toEqual(before);
    await expect(f.owner.query(c.get, { id: other })).rejects.toThrow();
  });
});

async function pilot(n = 1) {
  const f = await fixture(n);
  await f.enable();
  const { id } = await f.owner.mutation(c.create, f.create);
  const status = () => f.owner.query(c.status, { id });
  const complete = async () =>
    f.t.run(async (ctx) => {
      for (const key of f.taskIds) {
        const task = (await ctx.db.get(key))!;
        const states = await ctx.db
          .query("listStatuses")
          .withIndex("by_list", (q) => q.eq("listId", task.listId))
          .collect();
        await ctx.db.patch(key, {
          statusId: states.find((x) => x.category === "complete")!._id,
          completedAt: Date.now(),
        });
      }
    });
  const reviewArgs = async (i = 0) => {
    const state = await status();
    return {
      id,
      revision: state.revision,
      criterionId: state.requirements[i].id,
      subject: state.requirements[i].subject,
      verdict: "passed" as const,
      reference: "review-" + i,
      requestId: "proof-" + state.revision + "-" + i,
    };
  };
  const review = async (i = 0) =>
    f.reviewer.mutation(c.review, await reviewArgs(i));
  const acceptArgs = async () => {
    const s = await status();
    return {
      id,
      revision: s.revision,
      basis: s.basis,
      requestId: "accept" + s.revision,
    };
  };
  const accept = async () => f.owner.mutation(c.accept, await acceptArgs());
  return { ...f, id, status, complete, reviewArgs, review, acceptArgs, accept };
}
describe("independent work states", () => {
  it("separates a delivered message, consumed wake, successful attempt and owner decision", async () => {
    const f = await pilot();
    await f.dispatch();
    const after = await f.status();
    expect(after.requirements[0]).toMatchObject({
      attempt: "dispatched",
      verification: "pending",
    });
    expect(after.requirements[0].delivery).not.toBe("acknowledged");
    const old = await f.reviewArgs();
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
      summary: "Done",
    });
    await f.t.mutation(api.agentApi.completeTask, { ...claim, runId });
    expect((await f.status()).requirements[0].delivery).toBe("poll_required");
    const wake = (await f.t.run((ctx) =>
      ctx.db
        .query("agentPingDeliveries")
        .filter((q) => q.eq(q.field("taskId"), f.taskId))
        .first(),
    ))!;
    await f.t.mutation(api.agentApi.acknowledgeWakeDelivery, {
      apiKey: BACKEND_KEY,
      deliveryId: wake._id,
    });
    const state = await f.status();
    expect(state.requirements[0]).toMatchObject({
      delivery: "acknowledged",
      attempt: "succeeded",
      verification: "pending",
    });
    expect(state.acceptance).toBe("pending");
    await expect(f.reviewer.mutation(c.review, old)).rejects.toThrow();
    await f.review();
    expect((await f.status()).verification).toBe("passed");
    await f.accept();
    expect(await f.status()).toMatchObject({
      acceptance: "accepted",
      outcome: "pending",
    });
  });
  it("keeps independent evidence current through reorder and selective amendments", async () => {
    const f = await pilot(2);
    await f.complete();
    await f.review();
    await f.review(1);
    await f.accept();
    const [a, b] = f.terms.requirements;
    const amend = (
      revision: number,
      requirements: typeof f.terms.requirements,
    ) =>
      f.owner.mutation(c.amend, {
        id: f.id,
        reason: "Revise",
        revision,
        terms: { ...f.terms, requirements },
        requestId: "r" + revision,
      });
    await amend(1, [b, a]);
    expect(await f.status()).toMatchObject({
      verification: "passed",
      acceptance: "stale",
    });
    await amend(2, [{ ...b, subjectRevision: "rev2" }, a]);
    const state = await f.status();
    expect(state.requirements.map((x) => x.verification)).toEqual([
      "stale",
      "passed",
    ]);
    await expect(f.accept()).rejects.toThrow();
    await f.review();
    await f.accept();
    await f.t.run((ctx) =>
      ctx.db.patch(a.taskId, { description: "New input" }),
    );
    expect((await f.status()).requirements.map((x) => x.verification)).toEqual([
      "passed",
      "stale",
    ]);
    expect((await f.status()).acceptance).toBe("stale");
  });
  it("blocks missing proof, self review, stale acceptance and missing tasks", async () => {
    const f = await pilot();
    await f.complete();
    const before = await f.acceptArgs();
    await expect(f.accept()).rejects.toThrow();
    const args = await f.reviewArgs();
    await expect(f.owner.mutation(c.review, args)).rejects.toThrow();
    await expect(
      f.reviewer.mutation(c.review, { ...args, reference: " " }),
    ).rejects.toThrow();
    await f.review();
    expect((await f.review()).replayed).toBe(true);
    await expect(f.owner.mutation(c.accept, before)).rejects.toThrow();
    await expect(
      f.reviewer.mutation(c.accept, await f.acceptArgs()),
    ).rejects.toThrow();
    await f.accept();
    await f.t.run((ctx) => ctx.db.delete(f.taskId));
    expect(await f.status()).toMatchObject({
      acceptance: "stale",
      requirements: [{ blocker: "missing task" }],
    });
    await expect(f.accept()).rejects.toThrow();
  });
  it("latches contradictory verdicts even if a later pass arrives", async () => {
    const f = await pilot();
    await f.complete();
    const args = await f.reviewArgs();
    await f.review();
    await f.reviewer.mutation(c.review, {
      ...args,
      requestId: "conflict",
      verdict: "failed",
      reference: "repro",
    });
    await f.reviewer.mutation(c.review, { ...args, requestId: "retry" });
    expect((await f.status()).verification).toBe("disputed");
    await expect(f.accept()).rejects.toThrow();
  });
  it.each([
    "removed",
    "assignee",
    "hold",
    "unsettled",
    "reopened",
    "context",
  ] as const)("prevents false closure after %s", async (reason) => {
    const f = await pilot();
    if (reason === "unsettled") {
      await f.dispatch();
      await acknowledgePlanTask(f.t, BACKEND_KEY, f.taskId);
      const claim = { apiKey: BACKEND_KEY, taskId: f.taskId };
      await f.t.mutation(api.agentApi.claimTask, claim);
      const runId = await f.t.mutation(api.agentApi.startRun, {
        ...claim,
        title: "Publish",
      });
      await f.t.mutation(api.agentApi.finishRun, {
        apiKey: BACKEND_KEY,
        runId,
        status: "succeeded",
        summary: "Test",
      });
      await f.t.mutation(api.agentApi.completeTask, { ...claim, runId });
    } else await f.complete();
    await f.review();
    await f.accept();
    await f.t.run(async (ctx) => {
      if (reason === "removed") await ctx.db.delete(f.membership);
      if (reason === "assignee")
        await ctx.db.patch(f.taskId, { assigneeClerkIds: ["reviewer"] });
      if (reason === "hold")
        await ctx.db.patch(f.taskId, { executionRecovery: "pending" });
      if (reason === "reopened")
        await ctx.db.patch(f.taskId, { completedAt: undefined });
      if (reason === "context") {
        const packet = (await ctx.db.query("taskContextPackets").first())!;
        const doc = (await ctx.db.get(packet.packetId))!;
        await ctx.db.patch(doc._id, { version: doc.version + 1 });
      }
      if (reason === "unsettled") {
        const handoff = (await ctx.db.query("executionHandoffs").unique())!._id;
        const assignment = (await ctx.db
          .query("executionAssignments")
          .unique())!._id;
        await ctx.db.insert("executionEffects", {
          workspaceId: f.workspaceId,
          taskId: f.taskId,
          handoffId: handoff,
          assignmentId: assignment,
          generation: 1,
          sequence: 1,
          actionKey: "a",
          action: "send",
          requestDigest: "r",
          receiver: "fake",
          state: "unknown",
          revision: 1,
          createdAt: 1,
        });
      }
    });
    expect((await f.status()).acceptance).toBe("stale");
    await expect(
      f.owner.mutation(c.accept, {
        ...(await f.acceptArgs()),
        requestId: "again",
      }),
    ).rejects.toThrow();
  });
  it("tracks and corrects an observation without rewriting review or acceptance", async () => {
    const f = await pilot();
    await f.complete();
    await f.review();
    const args = {
      id: f.id,
      revision: 1,
      reference: "export observation",
      result: "met" as const,
      requestId: "first",
    };
    await expect(
      f.owner.mutation(c.observe, {
        ...args,
        acceptanceId: (await f.owner.query(c.events, { id: f.id })).page[0]._id,
      }),
    ).rejects.toThrow();
    const { eventId } = await f.accept();
    const initial = { ...args, acceptanceId: eventId };
    const first = await f.owner.mutation(c.observe, initial);
    await expect(
      f.owner.mutation(c.observe, { ...initial, requestId: "outdated" }),
    ).rejects.toThrow();
    await f.owner.mutation(c.observe, {
      ...initial,
      requestId: "correction",
      result: "missed",
      previousId: first.eventId,
      reference: "reconciliation",
    });
    expect(await f.status()).toMatchObject({
      verification: "passed",
      acceptance: "accepted",
      outcome: "missed",
    });
    expect(
      (await f.owner.query(c.events, { id: f.id })).page.map((e) => e.kind),
    ).toEqual(["outcome", "outcome", "acceptance", "review"]);
  });
});

describe("direct reads and attempt isolation", () => {
  it("projects the same current records through both the plan and its linked task", async () => {
    const f = await pilot();
    const state = await f.status();
    for (const source of [f.task, f.source]) {
      expect(await f.owner.query(c.forSource, { source })).toEqual({
        records: [state],
        more: false,
      });
    }
    await f.t.run((ctx) => ctx.db.delete(f.membership));
    await expect(
      f.reviewer.query(c.forSource, { source: f.task }),
    ).rejects.toThrow();
    await expect(f.reviewer.query(c.events, { id: f.id })).rejects.toThrow();
  });
  it("keeps the old worker's evidence off a replacement run", async () => {
    const f = await pilot();
    await f.dispatch();
    const claim = { apiKey: BACKEND_KEY, taskId: f.taskId };
    await acknowledgePlanTask(f.t, BACKEND_KEY, f.taskId);
    const start = async () => {
      await f.t.mutation(api.agentApi.claimTask, claim);
      return f.t.mutation(api.agentApi.startRun, { ...claim, title: "Export" });
    };
    const runId = await start();
    const prior = await f.reviewArgs();
    await f.t.mutation(api.agentApi.finishRun, {
      apiKey: BACKEND_KEY,
      runId,
      status: "failed",
    });
    const next = await start();
    await f.t.mutation(api.agentApi.finishRun, {
      apiKey: BACKEND_KEY,
      runId: next,
      status: "succeeded",
      summary: "Ready",
    });
    await f.t.mutation(api.agentApi.completeTask, { ...claim, runId: next });
    await expect(f.reviewer.mutation(c.review, prior)).rejects.toThrow(
      /stale/i,
    );
    expect((await f.status()).requirements[0].generation).toBe(2);
    await f.review();
    await f.accept();
  });
  it("serializes two owner requests and preserves a negative verdict after acceptance", async () => {
    const f = await pilot();
    await f.complete();
    await f.review();
    const args = await f.acceptArgs();
    const responses = await Promise.allSettled([
      f.owner.mutation(c.accept, args),
      f.owner.mutation(c.accept, { ...args, requestId: "other" }),
    ]);
    expect(responses.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    await f.reviewer.mutation(c.review, {
      ...(await f.reviewArgs()),
      requestId: "correct",
      verdict: "failed",
      reference: "contradiction",
    });
    expect(await f.status()).toMatchObject({
      acceptance: "stale",
      verification: "disputed",
      ready: false,
    });
  });
});
it("requires a new verdict after a task edit and revert even when the final text is identical", async () => {
  const f = await pilot(2);
  await f.complete();
  await f.review(0);
  await f.review(1);
  await f.accept();
  const title = (await f.t.run((ctx) => ctx.db.get(f.taskId)))!.title;
  for (const value of ["Replacement title", title])
    await f.owner.mutation(api.tasks.update, {
      taskId: f.taskId,
      title: value,
    });
  const result = await f.status();
  expect(result.requirements.map((x) => x.verification)).toEqual([
    "stale",
    "passed",
  ]);
  expect(result.acceptance).toBe("stale");
});

describe("preview before committing", () => {
  it("creates ordinary work and previews it without writing or requiring a reviewer", async () => {
    const f = await fixture();
    const { listId } = (await f.t.run((ctx) => ctx.db.get(f.taskId)))!;
    const id = await f.owner.mutation(api.tasks.create, {
      listId,
      title: "Quick export",
    });
    const source = { kind: "task" as const, id };
    const data = await f.owner.query(c.editor, { source });
    expect(data).toMatchObject({
      title: "Quick export",
      revision: 0,
      enabled: false,
    });
    await f.t.run((ctx) => ctx.db.delete(f.membership));
    const terms = {
      ...f.terms,
      requirements: [
        { ...f.terms.requirements[0], taskId: id, reviewerId: "" },
      ],
    };
    const before = await f.t.run((ctx) => ctx.db.get(id));
    const preview = await f.owner.query(c.preview, {
      source,
      terms,
      revision: 0,
    });
    expect(preview).toMatchObject({
      canSave: false,
      missingReviewers: 1,
      impact: [{ change: "new" }],
    });
    expect(await f.t.run((ctx) => ctx.db.get(id))).toEqual(before);
    expect(
      await f.t.run((ctx) => ctx.db.query("commitments").collect()),
    ).toHaveLength(0);
    await f.enable();
    await expect(
      f.owner.mutation(c.create, {
        source,
        terms,
        requestId: "req",
        previewId: preview.previewId,
      }),
    ).rejects.toThrow();
  });
  it.each(["task", "plan"] as const)(
    "guards saved %s terms, keeps the request retryable and detects task changes",
    async (kind) => {
      const f = await fixture();
      await f.enable();
      const source = kind === "task" ? f.task : f.source;
      const args = { source, revision: 0, terms: f.terms };
      const first = await f.owner.query(c.preview, args);
      expect(first.canSave).toBe(true);
      const save = { ...f.create, source, previewId: first.previewId };
      await expect(
        f.owner.mutation(c.create, {
          ...save,
          terms: { ...f.terms, objective: "Swap" },
        }),
      ).rejects.toThrow(/preview/i);
      await f.owner.mutation(api.tasks.update, {
        taskId: f.taskId,
        title: "Corrected export",
        dueDate: f.terms.deadline + 60000,
      });
      await expect(f.owner.mutation(c.create, save)).rejects.toThrow(
        /preview/i,
      );
      const fresh = await f.owner.query(c.preview, args);
      expect(fresh.lateTasks).toBe(1);
      const command = { ...save, previewId: fresh.previewId };
      const created = await f.owner.mutation(c.create, command);
      expect(await f.owner.mutation(c.create, command)).toMatchObject({
        id: created.id,
        replayed: true,
      });
    },
  );
  it("previews only actual review losses, matches the write and holds prior acceptance", async () => {
    const f = await pilot(2);
    await f.complete();
    await f.review(0);
    await f.review(1);
    await f.accept();
    const [a, b] = f.terms.requirements;
    const terms = {
      ...f.terms,
      requirements: [b, { ...a, criterion: "Corrected criteria" }],
    };
    const preview = await f.owner.query(c.preview, {
      source: f.source,
      terms,
      revision: 1,
    });
    expect(preview.impact).toMatchObject([
      { id: b.id, change: "retained" },
      { id: a.id, change: "recheck" },
    ]);
    expect(preview.acceptance).toBe("stale");
    expect((await f.status()).acceptance).toBe("accepted");
    const edit = {
      id: f.id,
      revision: 1,
      reason: "Corrected",
      terms,
      requestId: "amend",
      previewId: preview.previewId,
    };
    const result = await f.owner.mutation(c.amend, edit);
    expect(result.affected).toEqual(preview.affected);
    expect((await f.status()).requirements.map((x) => x.verification)).toEqual([
      "passed",
      "stale",
    ]);
    expect((await f.owner.mutation(c.amend, edit)).replayed).toBe(true);
    await expect(
      f.owner.query(c.preview, { source: f.source, terms, revision: 1 }),
    ).rejects.toThrow(/stale/i);
  });
  it("rejects a concurrent verdict between preview and amendment", async () => {
    const f = await pilot(2);
    await f.complete();
    await f.review();
    const terms = { ...f.terms, requirements: [f.terms.requirements[0]] };
    const preview = await f.owner.query(c.preview, {
      source: f.source,
      terms,
      revision: 1,
    });
    expect(preview.impact.map((x) => x.change)).toEqual([
      "retained",
      "removed",
    ]);
    await f.review(1);
    await expect(
      f.owner.mutation(c.amend, {
        id: f.id,
        revision: 1,
        reason: "scope",
        terms,
        requestId: "edit",
        previewId: preview.previewId,
      }),
    ).rejects.toThrow(/preview/i);
    expect((await f.status()).revision).toBe(1);
  });
  it("keeps private members, denied work and orphaned reviewers outside the preview", async () => {
    const f = await fixture();
    await f.enable();
    const args = { source: f.source, terms: f.terms, revision: 0 };
    const preview = await f.owner.query(c.preview, args);
    await f.t.run((ctx) =>
      ctx.db.patch(f.spaceId, { private: true, memberClerkIds: [] }),
    );
    expect(
      (await f.owner.query(c.editor, { source: f.source }))?.people.map(
        (p) => p.id,
      ),
    ).not.toContain("reviewer");
    expect(await f.reviewer.query(c.editor, { source: f.source })).toBeNull();
    await expect(f.owner.query(c.preview, args)).rejects.toThrow(/reviewer/i);
    await expect(
      f.owner.mutation(c.create, { ...f.create, previewId: preview.previewId }),
    ).rejects.toThrow();
  });
});

it("excludes the person holding the work even before assignment", async () => {
  const f = await fixture();
  await f.enable();
  const input = { source: f.source, terms: f.terms, revision: 0 };
  const before = await f.owner.query(c.preview, input);
  await f.t.run((ctx) =>
    ctx.db.patch(f.taskId, { claimedByActorId: "reviewer" }),
  );
  const data = await f.owner.query(c.editor, { source: f.source });
  expect(data?.tasks[0].assignees).toContain("reviewer");
  await expect(f.owner.query(c.preview, input)).rejects.toThrow(/reviewer/i);
  await expect(
    f.owner.mutation(c.create, { ...f.create, previewId: before.previewId }),
  ).rejects.toThrow(/reviewer/i);
  await expect(f.owner.mutation(c.create, f.create)).rejects.toThrow(
    /reviewer/i,
  );
});
