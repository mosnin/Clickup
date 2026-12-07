import type { MutationCtx, QueryCtx } from "./_generated/server";
import type { Doc, Id } from "./_generated/dataModel";

// Sticky removal for agents that arrive with Admetos agent tokens. Such an
// agent is provisioned on first use (convex/admetosAgents.ts), so deleting
// its row alone is undone by its next token. A block row keyed by
// (workspace, Govern id) is what makes the removal last.

export async function isAdmetosAgentBlocked(
  ctx: QueryCtx | MutationCtx,
  workspaceId: Id<"workspaces">,
  admetosAgentId: string,
): Promise<boolean> {
  const row = await ctx.db
    .query("admetosAgentBlocks")
    .withIndex("by_workspace_agent", (q) =>
      q.eq("workspaceId", workspaceId).eq("admetosAgentId", admetosAgentId),
    )
    .first();
  return row !== null;
}

/** Idempotent: a second block for the same pair writes nothing. */
export async function blockAdmetosAgent(
  ctx: MutationCtx,
  args: {
    workspaceId: Id<"workspaces">;
    admetosAgentId: string;
    reason: Doc<"admetosAgentBlocks">["reason"];
    blockedBy: string;
  },
): Promise<void> {
  if (await isAdmetosAgentBlocked(ctx, args.workspaceId, args.admetosAgentId)) {
    return;
  }
  await ctx.db.insert("admetosAgentBlocks", { ...args, createdAt: Date.now() });
}

/** Delete every registered Admetos token of one Operate agent. */
export async function revokeAdmetosAgentTokens(
  ctx: MutationCtx,
  agentId: Id<"agents">,
): Promise<number> {
  const rows = await ctx.db
    .query("admetosAgentTokens")
    .withIndex("by_agent", (q) => q.eq("agentId", agentId))
    .collect();
  for (const row of rows) await ctx.db.delete(row._id);
  return rows.length;
}
