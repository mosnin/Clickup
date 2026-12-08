import { NextResponse, type NextRequest } from "next/server";
import {
  dockUrl,
  sessionOrg,
  startSignIn,
  type DockFlow,
} from "@/lib/admetos/dock";
import { admetosConfig, randomToken, safeReturnTo } from "@/lib/admetos/oidc";
import { SESSION_COOKIE, openSession } from "@/lib/admetos/session";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Start the dock sign-in (src/lib/admetos/dock.ts): PKCE S256 and state held
// in a short-lived sealed cookie, the org the person signed in to as the hint,
// and silent first, so a person already signed in to Admetos never sees a page.
export async function GET(req: NextRequest) {
  const base = dockUrl();
  const config = admetosConfig();
  const session = config
    ? await openSession(req.cookies.get(SESSION_COOKIE)?.value, config.sessionSecret)
    : null;
  const org = sessionOrg(session);
  if (!base || !config || !session || !org) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }
  const flow: DockFlow = {
    state: randomToken(),
    verifier: randomToken(48),
    sub: session.sub,
    org,
    next: safeReturnTo(req.nextUrl.searchParams.get("next"), "/dashboard"),
    silent: true,
  };
  return await startSignIn(req.nextUrl.origin, base, config.sessionSecret, flow);
}
