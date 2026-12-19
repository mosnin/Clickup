import { v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import {
  internalMutation,
  mutation,
  query,
  type MutationCtx,
  type QueryCtx,
} from "./_generated/server";
import { scope, writable } from "./commitments";
import { endpoint, provider } from "./providerSchema";
import {
  capabilities,
  label,
  linkFor,
  mapped,
  natural,
  requireThat,
} from "./providerPolicy";

async function history(
  ctx: MutationCtx,
  linkId: Id<"providerLinks">,
  revision: number,
  state: Doc<"providerLinks">["state"],
  actor: string,
  reason: string,
) {
  label(reason, 300);
  await ctx.db.insert("providerChanges", {
    linkId,
    revision,
    state,
    actor,
    reason,
    at: Date.now(),
  });
  return { linkId, revision, state };
}

// The installation adapter supplies already verified organization and remote
// scope. A browser may pause an existing link, never mint one or undo removal.
export const provision = internalMutation({
  args: {
    ...endpoint,
    provider,
    version: v.literal(1),
    expectedRevision: v.number(),
    reason: v.string(),
  },
  handler: async (ctx, { expectedRevision, reason, ...args }) => {
    for (const field of [args.org, args.installation, args.remoteScope])
      label(field);
    natural(args.epoch);
    natural(expectedRevision);
    requireThat(await mapped(ctx, args), "No active public workspace mapping");
    await writable(ctx, args.workspaceId);
    const [prior, remote] = await Promise.all([
      linkFor(ctx, args.spaceId, args.provider),
      ctx.db
        .query("providerLinks")
        .withIndex("by_remote", (q) =>
          q
            .eq("provider", args.provider)
            .eq("org", args.org)
            .eq("installation", args.installation)
            .eq("remoteScope", args.remoteScope),
        )
        .unique(),
    ]);
    requireThat(
      (prior?.revision ?? 0) === expectedRevision && remote?._id === prior?._id,
      "Stale or conflicting mapping",
    );
    if (prior) {
      requireThat(
        prior.workspaceId === args.workspaceId &&
          (prior.state === "removed" || prior.epoch !== args.epoch),
        "Remove existing mapping first",
      );
    }
    const fields = {
      ...args,
      state: "active" as const,
      revision: expectedRevision + 1,
      at: Date.now(),
    };
    const id = prior ? prior._id : await ctx.db.insert("providerLinks", fields);
    if (prior) await ctx.db.patch(id, fields);
    return history(ctx, id, fields.revision, "active", "adapter", reason);
  },
});
export const remove = internalMutation({
  args: {
    linkId: v.id("providerLinks"),
    revision: v.number(),
    reason: v.string(),
  },
  handler: async (ctx, args) => {
    const link = await ctx.db.get(args.linkId);
    requireThat(
      link && link.revision === args.revision && link.state !== "removed",
      "Stale removal",
    );
    await ctx.db.patch(link._id, {
      state: "removed",
      revision: args.revision + 1,
      at: Date.now(),
    });
    return history(
      ctx,
      link._id,
      args.revision + 1,
      "removed",
      "adapter",
      args.reason,
    );
  },
});
export const setPaused = mutation({
  args: {
    spaceId: v.id("spaces"),
    provider,
    revision: v.number(),
    paused: v.boolean(),
    reason: v.string(),
  },
  handler: async (ctx, args) => {
    const { actor, w } = await scope(ctx, args.spaceId);
    requireThat(w.ownerClerkId === actor, "Workspace owner required");
    const link = await linkFor(ctx, args.spaceId, args.provider);
    requireThat(
      link &&
        link.workspaceId === w._id &&
        link.revision === args.revision &&
        link.state === (args.paused ? "active" : "paused"),
      "Stale link",
    );
    if (!args.paused) {
      await writable(ctx, w._id);
      requireThat(await mapped(ctx, link), "Mapping unavailable");
    }
    const state = args.paused ? "paused" : "active";
    await ctx.db.patch(link._id, {
      state,
      revision: link.revision + 1,
      at: Date.now(),
    });
    return history(ctx, link._id, link.revision + 1, state, actor, args.reason);
  },
});
export const discover = query({
  args: { spaceId: v.id("spaces") },
  handler: async (ctx, { spaceId }) => discovery(ctx, spaceId),
});
export async function discovery(ctx: QueryCtx, spaceId: Id<"spaces">) {
  const { w, actor } = await scope(ctx, spaceId);
  const owner = w.ownerClerkId === actor;
  const links = await Promise.all(
    (Object.keys(capabilities) as (keyof typeof capabilities)[]).map(
      async (provider) => {
        const link = await linkFor(ctx, spaceId, provider);
        const status = !link
          ? "unconfigured"
          : link.workspaceId !== w._id || !(await mapped(ctx, link))
            ? "unavailable"
            : link.state;
        const detail =
          link && link.workspaceId === w._id && owner
            ? await ctx.db
                .query("providerChanges")
                .withIndex("by_link", (q) => q.eq("linkId", link._id))
                .order("desc")
                .take(5)
            : [];
        return {
          provider,
          capability: capabilities[provider],
          version: 1,
          status,
          revision: status === "unavailable" ? 0 : (link?.revision ?? 0),
          history: detail.map(({ at, state, reason, revision }) => ({
            at,
            state,
            reason,
            revision,
          })),
        };
      },
    ),
  );
  return { owner, links };
}
