import { getSpaceForList } from "./_authz";
import type { MutationCtx } from "./_generated/server";
import { ConvexError } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import type { QueryCtx } from "./_generated/server";
import type { Infer } from "convex/values";
import { v } from "convex/values";
import { endpoint } from "./providerSchema";

type Kind = Doc<"providerLinks">["provider"];
const identity = v.object(endpoint);
export const capabilities = {
  pipes: "Request a review",
  govern: "Authorize an effect",
  poggle: "Verify a criterion",
} as const;

export function requireThat(value: unknown, reason: string): asserts value {
  if (!value) throw new ConvexError(reason);
}
export function label(value: string, max = 160) {
  requireThat(
    value.length > 0 && value.length <= max && value === value.trim(),
    "Invalid provider field",
  );
}
export function natural(n: number) {
  requireThat(Number.isSafeInteger(n) && n >= 0, "Invalid provider number");
}
export function linkFor(ctx: QueryCtx, spaceId: Id<"spaces">, provider: Kind) {
  return ctx.db
    .query("providerLinks")
    .withIndex("by_space", (q) =>
      q.eq("spaceId", spaceId).eq("provider", provider),
    )
    .unique();
}
export async function mapped(ctx: QueryCtx, source: Infer<typeof identity>) {
  const [w, s] = await Promise.all([
    ctx.db.get(source.workspaceId),
    ctx.db.get(source.spaceId),
  ]);
  return !!(
    w &&
    s &&
    w.admetosOrgId === source.org &&
    w.suspendedAt === undefined &&
    (w.providerEpoch ?? 0) === source.epoch &&
    s.parentType === "workspace" &&
    s.parentId === w._id &&
    !s.private &&
    s.archivedAt === undefined
  );
}
export async function activeLink(
  ctx: QueryCtx,
  id: Id<"providerLinks">,
  kind: Kind,
) {
  const link = await ctx.db.get(id);
  return link?.provider === kind &&
    link.state === "active" &&
    (await mapped(ctx, link))
    ? link
    : null;
}
export async function authenticate(
  ctx: QueryCtx,
  kind: Kind,
  source: Infer<typeof identity> & {
    revision: number;
    version: 1;
    delivery: string;
  },
) {
  label(source.delivery);
  const link = await linkFor(ctx, source.spaceId, kind);
  requireThat(
    link &&
      link.workspaceId === source.workspaceId &&
      link.org === source.org &&
      link.epoch === source.epoch &&
      link.installation === source.installation &&
      link.remoteScope === source.remoteScope &&
      link.state === "active" &&
      link.revision === source.revision &&
      link.version === source.version &&
      (await mapped(ctx, link)),
    "Provider unavailable or stale mapping",
  );
  return link;
}

export function workFor(ctx: QueryCtx, taskId: Id<"tasks">) {
  return ctx.db
    .query("providerWork")
    .withIndex("by_task", (q) => q.eq("taskId", taskId))
    .unique();
}
export async function dispatchHold(
  ctx: QueryCtx,
  task: Doc<"tasks">,
  plan: Doc<"executionPlans">,
) {
  const work = await workFor(ctx, task._id);
  if (!work) return null;
  if (
    work.planId !== plan._id ||
    work.spaceId !== plan.spaceId ||
    work.workspaceId !== plan.workspaceId
  )
    return "provider_scope_changed";
  const [pipes, govern, poggle, row, list, settings] = await Promise.all([
    activeLink(ctx, work.pipes, "pipes"),
    activeLink(ctx, work.govern, "govern"),
    activeLink(ctx, work.poggle, "poggle"),
    ctx.db.get(work.commitmentId),
    ctx.db.get(task.listId),
    ctx.db
      .query("commitmentSettings")
      .withIndex("by_workspace", (q) => q.eq("workspaceId", plan.workspaceId))
      .unique(),
  ]);
  if (
    !pipes ||
    !govern ||
    !poggle ||
    !settings?.enabled ||
    settings.linkVersion !== 1
  )
    return "provider_unavailable";
  if (
    !list ||
    (await getSpaceForList(ctx, list))?._id !== work.spaceId ||
    !row ||
    row.workspaceId !== plan.workspaceId ||
    row.spaceId !== plan.spaceId ||
    !row.terms.requirements.some(
      (r) =>
        r.taskId === task._id &&
        r.id === work.criterionId &&
        r.subjectRevision === work.subjectRevision,
    )
  )
    return "provider_input_changed";
  if (Math.min(work.due, row.terms.deadline) <= Date.now())
    return "provider_deadline";
  return null;
}
export async function remember(
  ctx: MutationCtx,
  link: Doc<"providerLinks">,
  delivery: string,
  hash: string,
) {
  const prior = await ctx.db
    .query("providerDeliveries")
    .withIndex("by_delivery", (q) =>
      q.eq("linkId", link._id).eq("delivery", delivery),
    )
    .unique();
  if (prior) {
    requireThat(prior.hash === hash, "Delivery conflict");
    return true;
  }
  await ctx.db.insert("providerDeliveries", {
    linkId: link._id,
    delivery,
    hash,
    at: Date.now(),
  });
  return false;
}
