import { describe, expect, it } from "vitest";
import { convexTest } from "convex-test";
import schema from "../convex/schema";
import { api } from "../convex/_generated/api";

// A person's row (email, suspension, erasure) is not something any signed-in
// stranger may read by naming their subject id. `users.listByClerkIds` handed
// it to anyone and nothing in the app used it, so it is gone; names reach the
// app through the member and assignee reads, which check the workspace.

const modules = import.meta.glob("../convex/**/*.*s");

describe("user rows", () => {
  it("cannot be read by subject id from outside a shared workspace", async () => {
    const t = convexTest(schema, modules);
    await t.run(async (ctx) => {
      await ctx.db.insert("users", { clerkId: "user_a", email: "a@one.test" });
      await ctx.db.insert("users", { clerkId: "user_b", email: "b@two.test" });
    });
    // Named through anyApi: the function is gone from the typed API.
    const listByClerkIds = (
      api.users as unknown as Record<string, typeof api.users.current>
    ).listByClerkIds;
    const read = t
      .withIdentity({ subject: "user_a" })
      .query(listByClerkIds, { clerkIds: ["user_b"] } as never);
    await expect(read).rejects.toThrow();
  });
});
