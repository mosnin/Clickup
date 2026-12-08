import { NextResponse, type NextRequest } from "next/server";
import {
  DOCK_COOKIE,
  DOCK_COOKIE_PATH,
  DOCK_FLOW_COOKIE,
  DOCK_MAX_AGE_S,
  backToApp,
  constantTimeEqual,
  dockUrl,
  logDock,
  needsInteraction,
  redeem,
  revoke,
  sessionOrg,
  startSignIn,
  type DockFlow,
  type DockHold,
} from "@/lib/admetos/dock";
import { admetosConfig, randomToken } from "@/lib/admetos/oidc";
import {
  SESSION_COOKIE,
  cookieOptions,
  openSealed,
  openSession,
  seal,
} from "@/lib/admetos/session";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Back from the agent layer's sign-in (src/lib/admetos/dock.ts). Redeems the
// dock code at once (it lives 60 seconds and works once), checks the session
// is this person's, in this org, for Operate, and seals the handle into the
// dock cookie. A silent attempt the agent layer cannot finish without the
// person is retried once, out loud.
export async function GET(req: NextRequest) {
  const base = dockUrl();
  const config = admetosConfig();
  if (!base || !config) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }
  const origin = req.nextUrl.origin;
  const params = req.nextUrl.searchParams;
  const flow = await openSealed<DockFlow>(
    req.cookies.get(DOCK_FLOW_COOKIE)?.value,
    config.sessionSecret,
  );
  const state = params.get("state");
  if (!flow || typeof flow.state !== "string" || !state || !constantTimeEqual(state, flow.state)) {
    logDock("return refused", flow ? "state_mismatch" : "flow_invalid");
    return backToApp(origin, flow?.next ?? "/dashboard", "failed");
  }

  // Still the person who started it, still in the same org.
  const session = await openSession(
    req.cookies.get(SESSION_COOKIE)?.value,
    config.sessionSecret,
  );
  if (!session || session.sub !== flow.sub || sessionOrg(session) !== flow.org) {
    logDock("return refused", "session_changed");
    return backToApp(origin, flow.next, "failed");
  }

  const error = params.get("dock_error");
  if (error) {
    if (flow.silent && needsInteraction(error)) {
      return await startSignIn(origin, base, config.sessionSecret, {
        ...flow,
        state: randomToken(),
        verifier: randomToken(48),
        silent: false,
      });
    }
    logDock("sign-in refused", /^[a-z_]{1,40}$/.test(error) ? error : "error");
    return backToApp(origin, flow.next, error === "access_denied" ? "cancelled" : "failed");
  }

  const code = params.get("dock_code");
  if (!code || code.length > 200) {
    logDock("return refused", "no_code");
    return backToApp(origin, flow.next, "failed");
  }
  const redeemed = await redeem(base, code, flow);
  if (!redeemed.ok) {
    logDock("redeem refused", redeemed.reason);
    return backToApp(origin, flow.next, "failed");
  }

  // A sign-in replaces any dock session this browser held before.
  const earlier = await openSealed<DockHold>(
    req.cookies.get(DOCK_COOKIE)?.value,
    config.sessionSecret,
  );
  if (earlier?.handle && earlier.handle !== redeemed.hold.handle) {
    await revoke(base, earlier.handle);
  }
  const res = backToApp(origin, flow.next, "on");
  res.cookies.set(
    DOCK_COOKIE,
    await seal(redeemed.hold, config.sessionSecret, DOCK_MAX_AGE_S),
    cookieOptions(DOCK_MAX_AGE_S, DOCK_COOKIE_PATH),
  );
  return res;
}
