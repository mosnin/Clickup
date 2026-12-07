import { NextResponse, type NextRequest } from "next/server";
import {
  ADMETOS_SCOPES,
  admetosConfig,
  discover,
  pkceChallenge,
  randomToken,
  safeReturnTo,
} from "@/lib/admetos/oidc";
import {
  AUTH_COOKIE,
  AUTH_MAX_AGE_S,
  cookieOptions,
  seal,
} from "@/lib/admetos/session";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Start "Sign in with Admetos": authorization code + PKCE S256, with state
// and nonce, all three held in one encrypted cookie only the callback reads.
export async function GET(req: NextRequest) {
  const config = admetosConfig();
  if (!config) {
    return NextResponse.json({ error: "admetos_unconfigured" }, { status: 503 });
  }
  const discovery = await discover(config);

  const state = randomToken();
  const nonce = randomToken();
  const verifier = randomToken(48);
  const returnTo = safeReturnTo(
    req.nextUrl.searchParams.get("redirect_url"),
    "/dashboard",
  );

  const authorize = new URL(discovery.authorization_endpoint);
  authorize.search = new URLSearchParams({
    response_type: "code",
    client_id: config.clientId,
    redirect_uri: `${req.nextUrl.origin}/api/auth/admetos/callback`,
    scope: ADMETOS_SCOPES,
    state,
    nonce,
    code_challenge: await pkceChallenge(verifier),
    code_challenge_method: "S256",
  }).toString();

  const res = NextResponse.redirect(authorize, 303);
  res.cookies.set(
    AUTH_COOKIE,
    await seal(
      { state, nonce, verifier, returnTo },
      config.sessionSecret,
      AUTH_MAX_AGE_S,
    ),
    cookieOptions(AUTH_MAX_AGE_S, "/api/auth/admetos"),
  );
  return res;
}
