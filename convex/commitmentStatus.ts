import { proofFor } from "./providerProof";
import type { Doc, Id } from "./_generated/dataModel";
import type { QueryCtx } from "./_generated/server";
import { getSpaceForList } from "./_authz";
import { latestExecutionAssignmentForTask } from "./executionLifecycle";
import { forTask } from "./executionHandoffs";
import { digest, eligible } from "./commitmentSupport";

type Row = Doc<"commitments">;
type Item = Row["terms"]["requirements"][number];

// Resolve fresh inputs for each distinct task. A missing or moved task never
// exposes its new contents to a reader at the old location.
async function inputs(
  ctx: QueryCtx,
  row: Row,
  taskId: Id<"tasks">,
  plan: Doc<"executionPlans"> | null,
) {
  const task = await ctx.db.get(taskId);
  if (!task) return null;
  const list = await ctx.db.get(task.listId);
  if (!list || (await getSpaceForList(ctx, list))?._id !== row.spaceId)
    return null;
  if (
    row.source.kind === "plan" &&
    (!plan ||
      plan.spaceId !== row.spaceId ||
      plan.workspaceId !== row.workspaceId ||
      !plan.tasks.some((t) => t.taskId === taskId && t.listId === task.listId))
  )
    return null;
  const [status, work, handoff, links, awaiting, unknown] = await Promise.all([
    ctx.db.get(task.statusId),
    latestExecutionAssignmentForTask(ctx, taskId),
    forTask(ctx, taskId),
    ctx.db
      .query("taskContextPackets")
      .withIndex("by_task", (q) => q.eq("taskId", taskId))
      .take(33),
    ctx.db
      .query("executionEffects")
      .withIndex("by_task_state", (q) =>
        q.eq("taskId", taskId).eq("state", "awaiting"),
      )
      .first(),
    ctx.db
      .query("executionEffects")
      .withIndex("by_task_state", (q) =>
        q.eq("taskId", taskId).eq("state", "unknown"),
      )
      .first(),
  ]);
  const packets =
    links.length > 32
      ? []
      : await Promise.all(links.map((l) => ctx.db.get(l.packetId)));
  const wake = work
    ? await ctx.db
        .query("agentPingDeliveries")
        .withIndex("by_execution_assignment", (q) =>
          q.eq("executionAssignmentId", work._id),
        )
        .order("desc")
        .first()
    : null;
  const delivery = !wake
    ? "none"
    : wake.acknowledgedAt !== undefined
      ? "acknowledged"
      : wake.status;
  const complete =
    status?.listId === task.listId &&
    ["complete", "closed"].includes(status.category) &&
    task.completedAt !== undefined;
  const superseded =
    handoff &&
    (handoff.currentAssignmentId !== work?._id ||
      handoff.generation !== work?.generation ||
      handoff.cancelledAt !== undefined ||
      handoff.reviewRequired);
  const blocker =
    task.executionHoldId || awaiting || unknown
      ? "receipt pending"
      : task.executionRecovery || task.thrashHeldAt !== undefined || superseded
        ? "recovery pending"
        : links.length > 32 || packets.some((p) => !p)
          ? "context incomplete"
          : work && work.status !== "succeeded"
            ? "attempt incomplete"
            : !complete
              ? "task incomplete"
              : null;
  // Equal content after an edit and revert is a different reviewed version.
  // Use the durable activity log so ordinary tasks need no extra write.
  const changes = await Promise.all(
    ["task.updated", "task.assigned", "task.status_changed"].map((type) =>
      ctx.db
        .query("events")
        .withIndex("by_subject_change", (q) =>
          q.eq("entityType", "task").eq("entityId", taskId).eq("type", type),
        )
        .order("desc")
        .first(),
    ),
  );
  const fingerprint = digest([
    changes.map((change) => change?._id),
    task._id,
    task.listId,
    task.title,
    task.description,
    task.statusId,
    task.completedAt,
    task.checklist,
    task.assigneeClerkIds.slice().sort(),
    task.requiredCapabilities,
    task.blockedByTaskIds,
    task.requiresApproval,
    task.approverIds,
    task.approvalsRequired,
    task.approverTeamId,
    task.approvedByClerkId,
    task.approvedAt,
    work?._id,
    work?.generation,
    work?.runId,
    work?.status,
    handoff?._id,
    plan?.contextRevision,
    packets.map((p) => [p?._id, p?.version]),
  ]);
  return {
    delivery,
    attempt: work?.status ?? "none",
    generation: work?.generation ?? null,
    blocker,
    fingerprint,
    task,
  };
}
type Inputs = Awaited<ReturnType<typeof inputs>>;
async function criterion(
  ctx: QueryCtx,
  row: Row,
  space: Doc<"spaces">,
  r: Item,
  epoch: number | undefined,
  input: Inputs,
) {
  const last = await ctx.db
    .query("commitmentEvents")
    .withIndex("by_verdict", (q) =>
      q
        .eq("commitmentId", row._id)
        .eq("kind", "review")
        .eq("criterionId", r.id),
    )
    .order("desc")
    .first();
  const inputSubject = digest([row._id, r, epoch, input?.fingerprint]);
  const proof = row.hasProviderWork
    ? await proofFor(ctx, row._id, r.id, inputSubject)
    : null;
  const subject = proof ? digest([inputSubject, proof.serial]) : inputSubject;
  const independent =
    r.reviewerId !== row.terms.ownerId &&
    r.reviewerId !== row.createdBy &&
    !input?.task.assigneeClerkIds.includes(r.reviewerId) &&
    input?.task.claimedByActorId !== r.reviewerId &&
    (await eligible(ctx, space, r.reviewerId));
  const localBlocker = !input
    ? "missing task"
    : !epoch
      ? "upgrade pending"
      : !independent
        ? "reviewer unavailable"
        : input.blocker;
  const blocker =
    localBlocker ??
    (proof && proof.status !== "passed" ? "Poggle " + proof.status : null);
  const current = last?.subject === subject && last.actor === r.reviewerId;
  const challenge =
    (current || !!proof) &&
    (await ctx.db
      .query("operationLog")
      .withIndex("by_key", (q) =>
        q.eq("key", digest(["challenge", row._id, r.id, inputSubject])),
      )
      .first());
  const verification =
    proof?.status === "disputed" || challenge
      ? "disputed"
      : proof?.status === "failed" || proof?.status === "withdrawn"
        ? "failed"
        : !last
          ? "pending"
          : !current || blocker
            ? "stale"
            : last.disputed || challenge
              ? "disputed"
              : (last.verdict ?? "pending");
  return {
    id: r.id,
    taskId: r.taskId,
    criterion: r.criterion,
    subjectRevision: r.subjectRevision,
    evidence: r.evidence,
    reviewerId: r.reviewerId,
    subject,
    inputSubject,
    proof,
    localBlocker,
    blocker,
    delivery: input?.delivery ?? "unknown",
    attempt: input?.attempt ?? "unknown",
    generation: input?.generation ?? null,
    verification,
    challenged: !!challenge,
    currentReview: current,
    reviewId: last?._id ?? null,
    reference: current ? last.reference : null,
  };
}
export async function project(ctx: QueryCtx, row: Row, space: Doc<"spaces">) {
  const [plan, current, accepted, accountable] = await Promise.all([
    row.source.kind === "plan" ? ctx.db.get(row.source.id) : null,
    ctx.db
      .query("commitmentRevisions")
      .withIndex("by_revision", (q) =>
        q.eq("commitmentId", row._id).eq("revision", row.revision),
      )
      .unique(),
    ctx.db
      .query("commitmentEvents")
      .withIndex("by_verdict", (q) =>
        q.eq("commitmentId", row._id).eq("kind", "acceptance"),
      )
      .order("desc")
      .first(),
    eligible(ctx, space, row.terms.ownerId),
  ]);
  const tasks = new Map<Id<"tasks">, Promise<Inputs>>();
  for (const r of row.terms.requirements)
    if (!tasks.has(r.taskId))
      tasks.set(r.taskId, inputs(ctx, row, r.taskId, plan));
  const requirements = await Promise.all(
    row.terms.requirements.map(async (r) =>
      criterion(
        ctx,
        row,
        space,
        r,
        current?.epochs.find((e) => e.id === r.id)?.since,
        (await tasks.get(r.taskId)) ?? null,
      ),
    ),
  );
  const verification =
    ["disputed", "failed", "stale", "pending"].find((v) =>
      requirements.some((r) => r.verification === v),
    ) ?? "passed";
  const basis = digest([
    row._id,
    row.revision,
    requirements.map((r) => [r.id, r.subject, r.reviewId]),
  ]);
  const ready =
    accountable &&
    requirements.length > 0 &&
    verification === "passed" &&
    requirements.every((r) => !r.blocker);
  const acceptance = !accepted
    ? "pending"
    : ready && accepted.basis === basis
      ? "accepted"
      : "stale";
  const decision = acceptance === "accepted" ? accepted : null;
  const observation = decision
    ? await ctx.db
        .query("commitmentEvents")
        .withIndex("by_acceptance", (q) =>
          q.eq("commitmentId", row._id).eq("acceptanceId", decision._id),
        )
        .order("desc")
        .first()
    : null;
  const due = decision ? decision.at + row.terms.horizonMs : null;
  return {
    id: row._id,
    objective: row.terms.objective,
    deadline: row.terms.deadline,
    timeZone: row.terms.timeZone,
    revision: row.revision,
    basis,
    requirements,
    verification,
    ready,
    acceptance,
    acceptanceId: decision?._id ?? null,
    observationId: observation?._id ?? null,
    measureBy: due,
    outcome:
      observation?.result ??
      (due !== null && Date.now() > due ? "unknown" : "pending"),
  };
}
