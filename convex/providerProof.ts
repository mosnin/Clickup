import type { Id } from "./_generated/dataModel";
import type { QueryCtx } from "./_generated/server";
import { activeLink } from "./providerPolicy";

export function latestProof(
  ctx: QueryCtx,
  id: Id<"providerWork">,
  input: string,
) {
  return ctx.db
    .query("providerEvidence")
    .withIndex("by_input", (q) => q.eq("workId", id).eq("input", input))
    .order("desc")
    .first();
}
export async function proofFor(
  ctx: QueryCtx,
  commitmentId: Id<"commitments">,
  criterionId: string,
  input: string,
) {
  const work = await ctx.db
    .query("providerWork")
    .withIndex("by_commitment", (q) =>
      q.eq("commitmentId", commitmentId).eq("criterionId", criterionId),
    )
    .unique();
  if (!work) return null;
  const [link, last] = await Promise.all([
    activeLink(ctx, work.poggle, "poggle"),
    latestProof(ctx, work._id, input),
  ]);
  const status = !link
    ? "unavailable"
    : !last
      ? "pending"
      : last.disputed
        ? "disputed"
        : last.linkRevision !== link.revision || last.expires <= Date.now()
          ? "stale"
          : last.result;
  return {
    status,
    reference: last?.reference ?? null,
    expires: last?.expires ?? null,
    serial: last?.serial ?? null,
  };
}
