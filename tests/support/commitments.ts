import { api } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";
import { capacityFixture } from "./dispatch";
const c = api.commitments;
export async function fixture(count = 1) {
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
export async function pilot(n = 1) {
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
