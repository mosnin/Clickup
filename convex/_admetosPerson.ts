import { ConvexError } from "convex/values";
import type { MutationCtx, QueryCtx } from "./_generated/server";
import type { Doc, Id } from "./_generated/dataModel";
import { sha256Hex } from "./_agentAuth";
import { ADMETOS_AGENT_WRITE_SCOPE } from "./_admetos";
import { noteTrace, splitTrace } from "./_admetosTrace";

// An Admetos PERSON access token, after the MCP route verified it offline and
// registered it (admetosPeople.registerPersonToken). This file turns the
// registered token back into the person it speaks for, and hands the caller a
// ctx whose identity IS that person, so every check downstream is the app's
// own: `_authz` (membership, private spaces, ownership), suspension, and the
// actor cores. Nothing here grants anything the person could not do signed
// in, and two things narrow it: the token's org pins it to one workspace, and
// a token without context:write cannot write.

export type Person = {
  subject: string;
  workspaceId: Id<"workspaces">;
  scopes: string[];
  canWrite: boolean;
  token: Doc<"admetosPersonTokens">;
};

/**
 * The person a registered token speaks for, re-checked on every call: the
 * token is live, the person still belongs to the workspace (removing them
 * revokes their client at once, not after the token expires), and neither
 * person nor workspace is suspended.
 */
export async function requirePersonByToken(
  ctx: QueryCtx | MutationCtx,
  rawToken: string,
  mode: "read" | "write" = "read",
): Promise<Person> {
  // The MCP route appends the request's trace (convex/_admetosTrace.ts).
  const { credential: token, traceId } = splitTrace(rawToken);
  noteTrace(ctx.db, traceId);
  const row = await ctx.db
    .query("admetosPersonTokens")
    .withIndex("by_token_hash", (q) => q.eq("tokenHash", sha256Hex(token)))
    .unique();
  if (!row || row.expiresAt <= Date.now()) {
    throw new ConvexError("Invalid API key");
  }
  const [workspace, membership, user] = await Promise.all([
    ctx.db.get(row.workspaceId),
    ctx.db
      .query("memberships")
      .withIndex("by_user_and_workspace", (q) =>
        q.eq("userClerkId", row.userClerkId).eq("workspaceId", row.workspaceId),
      )
      .unique(),
    ctx.db
      .query("users")
      .withIndex("by_clerk_id", (q) => q.eq("clerkId", row.userClerkId))
      .first(),
  ]);
  if (!workspace || !membership || !user) {
    throw new ConvexError("Invalid API key");
  }
  if (user.suspendedAt || workspace.suspendedAt !== undefined) {
    throw new ConvexError("Account suspended");
  }
  if (user.erasedAt) throw new ConvexError("This account was deleted");
  const canWrite = row.scopes.includes(ADMETOS_AGENT_WRITE_SCOPE);
  if (mode === "write" && !canWrite) {
    throw new ConvexError(
      `This connection is read-only (no ${ADMETOS_AGENT_WRITE_SCOPE} scope)`,
    );
  }
  return {
    subject: row.userClerkId,
    workspaceId: row.workspaceId,
    scopes: row.scopes,
    canWrite,
    token: row,
  };
}

/**
 * The same ctx, signed in as the person. `requireIdentity` and every
 * `_authz` helper read `ctx.auth`, so this is what makes the app's own
 * authorization the authorization for a person's AI client.
 */
export function asPerson<C extends QueryCtx | MutationCtx>(
  ctx: C,
  person: Person,
): C {
  const issuer = process.env.ADMETOS_ISSUER?.replace(/\/+$/, "") ?? "admetos";
  const identity = {
    subject: person.subject,
    issuer,
    tokenIdentifier: `${issuer}|${person.subject}`,
  };
  return {
    ...ctx,
    auth: { ...ctx.auth, getUserIdentity: async () => identity },
  };
}

/** A space this token may reach: in its workspace, never the person's other ones. */
export function requireTokenWorkspace(
  space: Doc<"spaces">,
  person: Person,
): void {
  if (space.parentType !== "workspace" || space.parentId !== person.workspaceId) {
    throw new ConvexError(
      "Outside this connection's workspace. It speaks for one Admetos organization.",
    );
  }
}
