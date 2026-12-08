import { NextResponse, type NextRequest } from "next/server";
import {
  DOCK_COOKIE,
  DOCK_COOKIE_PATH,
  DOCK_MAX_AGE_S,
  RENEW_BEFORE_MS,
  dockUrl,
  renewOnce,
  sessionOrg,
  tokenFor,
  type DockHold,
  type DockToken,
} from "@/lib/admetos/dock";
import { admetosConfig } from "@/lib/admetos/oidc";
import { isSessionRevoked } from "@/lib/admetos/revocations";
import {
  SESSION_COOKIE,
  cookieOptions,
  openSealed,
  openSession,
  seal,
} from "@/lib/admetos/session";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NO_STORE = { "cache-control": "no-store" };

// A person token for the browser's dock (src/lib/admetos/dock.ts). The token
// held is handed back while more than a minute is left, then renewed. A 401
// from the agent layer ends the dock session (sign in again); a 503 or no
// answer leaves it standing and tells the browser to try again shortly.
export async function POST(req: NextRequest) {
  const base = dockUrl();
  const config = admetosConfig();
  const session = config
    ? await openSession(req.cookies.get(SESSION_COOKIE)?.value, config.sessionSecret)
    : null;
  const org = sessionOrg(session);
  if (!base || !config || !session || !org) {
    return NextResponse.json({ error: "not_found" }, { status: 404, headers: NO_STORE });
  }
  if (session.sid) {
    try {
      if (await isSessionRevoked(session.sid)) {
        return NextResponse.json({ error: "unauthenticated" }, { status: 401, headers: NO_STORE });
      }
    } catch {
      // Fail closed: a deny-list we cannot read is not a pass.
      return NextResponse.json({ error: "unavailable" }, { status: 503, headers: NO_STORE });
    }
  }

  const signedOut = (clear: boolean) => {
    const res = NextResponse.json<DockToken>({ signedIn: false, org }, { headers: NO_STORE });
    if (clear) res.cookies.set(DOCK_COOKIE, "", cookieOptions(0, DOCK_COOKIE_PATH));
    return res;
  };

  const sealed = req.cookies.get(DOCK_COOKIE)?.value;
  const hold = await openSealed<DockHold>(sealed, config.sessionSecret);
  // A hold for another person or org (an earlier sign-in on this browser) is
  // nobody's to use now.
  if (!hold || hold.sub !== session.sub || hold.org !== org) return signedOut(Boolean(sealed));

  if (hold.expiresAt - Date.now() > RENEW_BEFORE_MS) {
    return NextResponse.json(tokenFor(base, hold), { headers: NO_STORE });
  }
  const renewal = await renewOnce(base, hold.handle);
  if (renewal.kind === "ended") return signedOut(true);
  if (renewal.kind === "unavailable") {
    return NextResponse.json({ error: "unavailable" }, { status: 503, headers: NO_STORE });
  }
  const next: DockHold = { ...hold, accessToken: renewal.accessToken, expiresAt: renewal.expiresAt };
  const res = NextResponse.json(tokenFor(base, next), { headers: NO_STORE });
  res.cookies.set(
    DOCK_COOKIE,
    await seal(next, config.sessionSecret, DOCK_MAX_AGE_S),
    cookieOptions(DOCK_MAX_AGE_S, DOCK_COOKIE_PATH),
  );
  return res;
}
