import type { Doc } from "./_generated/dataModel";
import type { QueryCtx } from "./_generated/server";
import { canAccessSpace } from "./_authz";
import { sha256Hex } from "./_agentAuth";
export function digest(value: unknown) {
  return sha256Hex(
    JSON.stringify(value, (_, v) =>
      v && typeof v === "object" && !Array.isArray(v)
        ? Object.fromEntries(
            Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
          )
        : v,
    ),
  );
}
export async function eligible(
  ctx: QueryCtx,
  space: Doc<"spaces">,
  subject: string,
) {
  const user = await ctx.db
    .query("users")
    .withIndex("by_clerk_id", (q) => q.eq("clerkId", subject))
    .first();
  return (
    !user?.suspendedAt &&
    !user?.erasedAt &&
    (await canAccessSpace(ctx, space, { subject }))
  );
}
