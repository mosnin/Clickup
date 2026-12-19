import { v } from "convex/values";
import { internalMutation } from "./_generated/server";
import { digest } from "./commitmentSupport";
import { writable } from "./commitments";
import { bind, forTask } from "./executionHandoffs";
import { latestExecutionAssignmentForTask } from "./executionLifecycle";
import { executionPolicyFor, planAuthorization } from "./executionPolicy";
import { getSpaceForList } from "./_authz";
import { envelope } from "./providerSchema";
import {
  authenticate,
  label,
  linkFor,
  natural,
  remember,
  requireThat,
} from "./providerPolicy";

// Resolve a visit to one approved manifest task. This adapter neither creates
// a second queue nor wakes a worker. Only the ordinary wave dispatcher may do so.
export const attach = internalMutation({
  args: {
    source: v.object(envelope),
    run: v.string(),
    visit: v.string(),
    responsibility: v.string(),
    procedure: v.string(),
    subjectRevision: v.string(),
    dispatcher: v.literal("operate"),
    due: v.number(),
    commitmentId: v.id("commitments"),
    criterionId: v.string(),
    planId: v.id("executionPlans"),
    taskId: v.id("tasks"),
  },
  handler: async (ctx, { source, ...input }) => {
    const pipes = await authenticate(ctx, "pipes", source);
    const { workspaceId, spaceId } = pipes;
    await writable(ctx, workspaceId);
    const {
      run,
      visit,
      responsibility,
      procedure,
      subjectRevision,
      due,
      taskId,
      planId,
      commitmentId,
      criterionId,
    } = input;
    for (const field of [
      run,
      visit,
      responsibility,
      procedure,
      subjectRevision,
      criterionId,
    ])
      label(field);
    natural(due);
    const occurrence = digest([run, visit, responsibility]);
    const hash = digest(input);
    await remember(ctx, pipes, source.delivery, hash);
    const existing = await ctx.db
      .query("providerWork")
      .withIndex("by_occurrence", (q) =>
        q.eq("pipes", pipes._id).eq("occurrence", occurrence),
      )
      .unique();
    if (existing) {
      requireThat(existing.hash === hash, "Occurrence conflict");
      return { taskId, handoffId: existing.handoffId, replayed: true };
    }
    const [plan, row, task, w, govern, poggle] = await Promise.all([
      ctx.db.get(planId),
      ctx.db.get(commitmentId),
      ctx.db.get(taskId),
      ctx.db.get(workspaceId),
      linkFor(ctx, spaceId, "govern"),
      linkFor(ctx, spaceId, "poggle"),
    ]);
    for (const link of [govern, poggle])
      requireThat(
        link &&
          link.org === pipes.org &&
          link.epoch === pipes.epoch &&
          link.workspaceId === workspaceId &&
          link.state === "active",
        "Required provider unavailable",
      );
    requireThat(
      plan &&
        w &&
        plan.workspaceId === workspaceId &&
        plan.spaceId === spaceId &&
        plan.reviewStatus === "approved" &&
        planAuthorization(plan, executionPolicyFor(w)).authorized,
      "Approved plan required",
    );
    requireThat(
      row &&
        row.workspaceId === workspaceId &&
        row.spaceId === spaceId &&
        row.source.kind === "plan" &&
        row.source.id === planId &&
        row.terms.requirements.some(
          (r) =>
            r.id === criterionId &&
            r.taskId === taskId &&
            r.subjectRevision === subjectRevision,
        ),
      "Responsibility does not match a current criterion",
    );
    requireThat(
      task &&
        task.completedAt === undefined &&
        !task.claimedByActorId &&
        plan.tasks.some((t) => t.taskId === taskId && t.listId === task.listId),
      "Fresh plan task required",
    );
    const list = await ctx.db.get(task.listId);
    requireThat(
      list && (await getSpaceForList(ctx, list))?._id === spaceId,
      "Task scope changed",
    );
    requireThat(
      due > Date.now() && due <= row.terms.deadline,
      "Invalid deadline",
    );
    requireThat(
      !(await forTask(ctx, taskId)) &&
        !(await latestExecutionAssignmentForTask(ctx, taskId)),
      "Task already in use",
    );
    const { handoff } = await bind(
      ctx,
      plan,
      taskId,
      {
        kind: "procedure",
        installation: pipes._id,
        run,
        visit,
        responsibility,
      },
      hash,
    );
    await ctx.db.patch(handoff._id, {
      dueAt: Math.min(due, task.dueDate ?? due),
    });
    if (!row.hasProviderWork)
      await ctx.db.patch(row._id, { hasProviderWork: true });
    await ctx.db.insert("providerWork", {
      pipes: pipes._id,
      govern: govern!._id,
      poggle: poggle!._id,
      workspaceId,
      spaceId,
      taskId,
      planId,
      handoffId: handoff._id,
      commitmentId,
      criterionId,
      procedure,
      subjectRevision,
      due,
      occurrence,
      hash,
      at: Date.now(),
    });
    return { taskId, handoffId: handoff._id, replayed: false };
  },
});
