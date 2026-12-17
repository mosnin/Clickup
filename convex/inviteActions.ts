"use node";

import { randomBytes } from "crypto";
import { ConvexError, v } from "convex/values";
import type { Id } from "./_generated/dataModel";
import { action } from "./_generated/server";
import { internal } from "./_generated/api";

// Sending a workspace invite. The link token is a capability (whoever holds
// /invite/<token> may join), so it is drawn here from the Node CSPRNG, the way
// agent keys are; `invites._create` does every check and the write.

export const create = action({
  args: {
    workspaceId: v.id("workspaces"),
    email: v.string(),
    role: v.union(v.literal("admin"), v.literal("member")),
  },
  handler: async (
    ctx,
    args,
  ): Promise<{ inviteId: Id<"invites">; token: string }> => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new ConvexError("Not authenticated");
    const token = randomBytes(24).toString("base64url");
    return await ctx.runMutation(internal.invites._create, { ...args, token });
  },
});
