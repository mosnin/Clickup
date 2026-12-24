import { httpAction } from "./_generated/server";
import { internal } from "./_generated/api";
import { constantTimeEquals } from "../src/lib/buzz/workflow-schema";

// Separate service credentials per organization. Disabled by default. No
// lookup of an arbitrary task without both the org key and exact event ID.
export const confirmTask = httpAction(async (ctx, request) => {
  const headers = { "cache-control": "no-store" };
  const reject = () => new Response(null, { status: 404, headers });
  const org = request.headers.get("x-admetos-org");
  const auth = request.headers.get("authorization");
  if (!org || !auth || !/^org_[A-Za-z0-9_-]{1,120}$/.test(org)) return reject();
  try {
    const keys = JSON.parse(process.env.OPERATE_PROOF_KEYS ?? "{}");
    const key = keys[org];
    if (
      typeof key !== "string" ||
      key.length < 32 ||
      !constantTimeEquals(auth, "Bearer " + key)
    )
      return reject();
    const body = await request.text();
    if (body.length > 1024) return reject();
    const { id, state, event } = JSON.parse(body);
    if (
      ![id, state, event].every(
        (x) => typeof x === "string" && x.length > 0 && x.length <= 128,
      )
    )
      return reject();
    const current = await ctx.runQuery(internal.admetosBus._currentTask, {
      org,
      id,
      state,
      event,
    });
    return current ? new Response(null, { status: 204, headers }) : reject();
  } catch {
    return reject();
  }
});
