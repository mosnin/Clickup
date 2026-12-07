import { NextResponse, type NextRequest } from "next/server";
import {
  admetosConfig,
  grantIsDead,
  refreshTokens,
  sessionFrom,
  verifyIdToken,
} from "@/lib/admetos/oidc";
import { isSessionRevoked } from "@/lib/admetos/revocations";
import {
  SESSION_COOKIE,
  SESSION_MAX_AGE_S,
  cookieOptions,
  openSession,
  seal,
  type AdmetosSession,
} from "@/lib/admetos/session";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NO_STORE = { "cache-control": "no-store" };
// Refresh a little early so a token handed to Convex is never about to lapse.
const SKEW_S = 60;

function signedOut() {
  const res = NextResponse.json(
    { error: "unauthenticated" },
    { status: 401, headers: NO_STORE },
  );
  res.cookies.set(SESSION_COOKIE, "", cookieOptions(0));
  return res;
}

function publicUser(session: AdmetosSession) {
  return {
    id: session.sub,
    name: session.name ?? null,
    givenName: session.givenName ?? null,
    email: session.email ?? null,
    picture: session.picture ?? null,
  };
}

// The Convex client's token source (ConvexProviderWithAuth.fetchAccessToken).
// Answers with the session's ID token — Convex validates it against the
// Admetos JWKS itself — refreshing it first when it is near expiry or the
// client asks (?refresh=1). A sid the issuer has logged out gets nothing.
export async function GET(req: NextRequest) {
  const config = admetosConfig();
  if (!config) return signedOut();

  const session = await openSession(
    req.cookies.get(SESSION_COOKIE)?.value,
    config.sessionSecret,
  );
  if (!session) return signedOut();

  if (session.sid) {
    try {
      if (await isSessionRevoked(session.sid)) return signedOut();
    } catch (err) {
      // Fail closed: a deny-list we cannot read is not a pass.
      console.error("[admetos] revocation check failed", err);
      return NextResponse.json(
        { error: "unavailable" },
        { status: 503, headers: NO_STORE },
      );
    }
  }

  const now = Math.floor(Date.now() / 1000);
  const force = req.nextUrl.searchParams.get("refresh") === "1";
  if (!force && session.idTokenExp - SKEW_S > now) {
    return NextResponse.json(
      { idToken: session.idToken, user: publicUser(session) },
      { headers: NO_STORE },
    );
  }

  if (!session.refreshToken) return signedOut();
  let next: AdmetosSession;
  try {
    const tokens = await refreshTokens(config, session.refreshToken);
    if (!tokens.id_token) return signedOut();
    const claims = await verifyIdToken(tokens.id_token, config, {
      sub: session.sub,
    });
    next = sessionFrom(
      tokens.id_token,
      claims,
      // Refresh tokens rotate on use; keep the old one only if none came back.
      tokens.refresh_token ?? session.refreshToken,
    );
    // A refreshed ID token need not repeat sid; the session keeps its own.
    next.sid ??= session.sid;
  } catch (err) {
    if (grantIsDead(err)) return signedOut();
    // An unreachable issuer is not a reason to end anyone's session.
    console.error("[admetos] refresh failed", err);
    return NextResponse.json(
      { error: "unavailable" },
      { status: 503, headers: NO_STORE },
    );
  }

  const res = NextResponse.json(
    { idToken: next.idToken, user: publicUser(next) },
    { headers: NO_STORE },
  );
  res.cookies.set(
    SESSION_COOKIE,
    await seal(next, config.sessionSecret, SESSION_MAX_AGE_S),
    cookieOptions(SESSION_MAX_AGE_S),
  );
  return res;
}
