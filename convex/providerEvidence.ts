import { v } from "convex/values";
import {
  internalMutation,
  internalQuery,
  type QueryCtx,
} from "./_generated/server";
import type { Id } from "./_generated/dataModel";
import { project } from "./commitmentStatus";
import { writable } from "./commitments";
import { digest } from "./commitmentSupport";
import { envelope, result } from "./providerSchema";
import {
  authenticate,
  label,
  natural,
  remember,
  requireThat,
  workFor,
} from "./providerPolicy";
import { latestProof } from "./providerProof";

const source = v.object(envelope);
async function resolve(
  ctx: QueryCtx,
  taskId: Id<"tasks">,
  linkId: Id<"providerLinks">,
) {
  const work = await workFor(ctx, taskId);
  requireThat(work && work.poggle === linkId, "Unmapped criterion");
  const [row, space] = await Promise.all([
    ctx.db.get(work.commitmentId),
    ctx.db.get(work.spaceId),
  ]);
  requireThat(
    space &&
      row &&
      row.workspaceId === work.workspaceId &&
      row.spaceId === space._id,
    "Commitment unavailable",
  );
  const check = (await project(ctx, row, space)).requirements.find(
    (r) => r.id === work.criterionId && r.taskId === taskId,
  );
  requireThat(
    check &&
      !check.localBlocker &&
      check.subjectRevision === work.subjectRevision,
    "Work or independent reviewer unavailable",
  );
  return { work, check };
}

// No task content, local reviewer credentials or private context cross the
// adapter. The target changes on task edits, a new attempt or owner reopen.
export const target = internalQuery({
  args: { source, taskId: v.id("tasks") },
  handler: async (ctx, args) => {
    const link = await authenticate(ctx, "poggle", args.source);
    const { check } = await resolve(ctx, args.taskId, link._id);
    return {
      taskId: args.taskId,
      criterionId: check.id,
      input: check.inputSubject,
      subjectRevision: check.subjectRevision,
      reviewerId: check.reviewerId,
    };
  },
});
export const ingest = internalMutation({
  args: {
    source,
    taskId: v.id("tasks"),
    criterionId: v.string(),
    input: v.string(),
    subjectRevision: v.string(),
    reviewerId: v.string(),
    serial: v.number(),
    reference: v.string(),
    result,
    expires: v.number(),
  },
  handler: async (ctx, { source, ...data }) => {
    const link = await authenticate(ctx, "poggle", source);
    await writable(ctx, link.workspaceId);
    const { work, check } = await resolve(ctx, data.taskId, link._id);
    const { serial, input, result, reference, expires } = data;
    label(reference, 300);
    natural(serial);
    natural(expires);
    requireThat(
      check.id === data.criterionId &&
        check.inputSubject === input &&
        check.reviewerId === data.reviewerId &&
        check.subjectRevision === data.subjectRevision,
      "Stale evidence or reviewer mismatch",
    );
    const hash = digest(data);
    await remember(ctx, link, source.delivery, hash);
    const last = await latestProof(ctx, work._id, input);
    if (last?.serial === serial) {
      requireThat(last.hash === hash, "Evidence serial conflict");
      return { id: last._id, replayed: true };
    }
    requireThat(!last || last.serial < serial, "Stale evidence serial");
    // Expired negative evidence must still fence an earlier pass. A new pass
    // cannot resolve a contradiction. Only a new review epoch can do so.
    requireThat(
      result !== "passed" || expires > Date.now(),
      "Expired evidence",
    );
    const disputed = !!last && (last.disputed || last.result !== result);
    const id = await ctx.db.insert("providerEvidence", {
      workId: work._id,
      input,
      serial,
      reference,
      result,
      expires,
      disputed,
      hash,
      linkRevision: link.revision,
      at: Date.now(),
    });
    return { id, replayed: false };
  },
});
