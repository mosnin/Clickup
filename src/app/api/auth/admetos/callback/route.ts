import { NextResponse, type NextRequest } from "next/server";
import {
  admetosConfig,
  exchangeCode,
  sessionFrom,
  verifyIdToken,
} from "@/lib/admetos/oidc";
import { isSessionRevoked } from "@/lib/admetos/revocations";
import { preloaderCookie } from "@/components/preloader/flag";
import {
  AUTH_COOKIE,
  SESSION_COOKIE,
  SESSION_MAX_AGE_S,
  cookieOptions,
  openPendingAuth,
  seal,
} from "@/lib/admetos/session";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Every failure lands back on the sign-in page with a reason code and no
// session; the in-flight auth cookie is cleared either way, so a code or a
// state can be tried exactly once.
function fail(req: NextRequest, reason: string) {
  const url = new URL("/sign-in", req.nextUrl.origin);
  url.searchParams.set("error", reason);
  const res = NextResponse.redirect(url, 303);
  res.cookies.set(AUTH_COOKIE, "", cookieOptions(0, "/api/auth/admetos"));
  return res;
}

export async function GET(req: NextRequest) {
  const config = admetosConfig();
  if (!config) return fail(req, "unconfigured");

  const params = req.nextUrl.searchParams;
  const pending = await openPendingAuth(
    req.cookies.get(AUTH_COOKIE)?.value,
    config.sessionSecret,
  );
  const state = params.get("state");
  if (!pending || !state || state !== pending.state) {
    return fail(req, "state");
  }
  if (params.get("error")) return fail(req, "denied");
  const code = params.get("code");
  if (!code) return fail(req, "code");

  let session;
  try {
    const tokens = await exchangeCode(config, {
      code,
      verifier: pending.verifier,
      redirectUri: `${req.nextUrl.origin}/api/auth/admetos/callback`,
    });
    if (!tokens.id_token) return fail(req, "token");
    const claims = await verifyIdToken(tokens.id_token, config, {
      nonce: pending.nonce,
    });
    session = sessionFrom(tokens.id_token, claims, tokens.refresh_token);
  } catch {
    return fail(req, "token");
  }
  // ADR 0020: a person who erased their account is never signed in again,
  // even by an issuer that still knows them.
  try {
    if (await isSessionRevoked(session.sid, session.sub)) {
      return fail(req, "account_deleted");
    }
  } catch {
    return fail(req, "unavailable");
  }

  const res = NextResponse.redirect(
    new URL(pending.returnTo, req.nextUrl.origin),
    303,
  );
  res.cookies.set(AUTH_COOKIE, "", cookieOptions(0, "/api/auth/admetos"));
  // The one-shot "just signed in" flag: the dashboard shell plays the
  // preloader once and clears it. No identity rides on it.
  res.cookies.set(preloaderCookie);
  res.cookies.set(
    SESSION_COOKIE,
    await seal(session, config.sessionSecret, SESSION_MAX_AGE_S),
    cookieOptions(SESSION_MAX_AGE_S),
  );
  return res;
}
