import { after, NextResponse, type NextRequest } from "next/server";
import {
  DOCK_COOKIE,
  DOCK_COOKIE_PATH,
  dockUrl,
  revoke,
  type DockHold,
} from "@/lib/admetos/dock";
import { admetosConfig, discover } from "@/lib/admetos/oidc";
import {
  SESSION_COOKIE,
  cookieOptions,
  openSealed,
  openSession,
} from "@/lib/admetos/session";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// End the local session, then hand off to the issuer's RP-initiated logout
// so signing out here signs out of every Admetos product.
async function logout(req: NextRequest) {
  const home = new URL("/", req.nextUrl.origin);
  const config = admetosConfig();
  let target: URL = home;
  if (config) {
    const session = await openSession(
      req.cookies.get(SESSION_COOKIE)?.value,
      config.sessionSecret,
    );
    // The specialist dock's session ends with this one, at the agent layer
    // too. After the response: signing out never waits on the agent layer.
    const dock = await openSealed<DockHold>(
      req.cookies.get(DOCK_COOKIE)?.value,
      config.sessionSecret,
    );
    const base = dockUrl();
    if (dock?.handle && base) after(() => revoke(base, dock.handle));
    try {
      const discovery = await discover(config);
      if (discovery.end_session_endpoint) {
        target = new URL(discovery.end_session_endpoint);
        target.searchParams.set("client_id", config.clientId);
        target.searchParams.set("post_logout_redirect_uri", home.toString());
        if (session) target.searchParams.set("id_token_hint", session.idToken);
      }
    } catch {
      // The issuer being unreachable must not trap anyone signed in here.
    }
  }
  const res = NextResponse.redirect(target, 303);
  res.cookies.set(SESSION_COOKIE, "", cookieOptions(0));
  res.cookies.set(DOCK_COOKIE, "", cookieOptions(0, DOCK_COOKIE_PATH));
  return res;
}

export const GET = logout;
export const POST = logout;
