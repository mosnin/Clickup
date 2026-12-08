import {
  createLocalJWKSet,
  jwtVerify,
  type JSONWebKeySet,
  type JWTPayload,
} from "jose";
import { admetosFetch, newTraceId } from "@convex/_admetosBus";
import type { AdmetosOrg, AdmetosSession } from "./session";

// A standard OpenID Connect relying party for Admetos Accounts: authorization
// code + PKCE S256, ID tokens verified offline against the issuer's JWKS.
// Nothing here is Admetos-specific beyond reading the `org` claim, so pointing
// ADMETOS_ISSUER at another issuer is the whole of "self-hosting".

export const ADMETOS_SCOPES =
  "openid profile email offline_access org:read";

// Algorithms we accept on anything signed by the issuer. `none` is never in
// the list, and jose refuses it outright when verifying against a key set.
const ALGORITHMS = ["EdDSA", "ES256", "RS256"];

const BACKCHANNEL_EVENT = "http://schemas.openid.net/event/backchannel-logout";

export type AdmetosConfig = {
  issuer: string;
  clientId: string;
  clientSecret?: string;
  sessionSecret: string;
};

/** Null when the deployment is not configured for Admetos. */
export function admetosConfig(): AdmetosConfig | null {
  const issuer = process.env.ADMETOS_ISSUER?.replace(/\/+$/, "");
  const clientId = process.env.ADMETOS_CLIENT_ID;
  const sessionSecret = process.env.ADMETOS_SESSION_SECRET;
  if (!issuer || !clientId || !sessionSecret) return null;
  return {
    issuer,
    clientId,
    clientSecret: process.env.ADMETOS_CLIENT_SECRET || undefined,
    sessionSecret,
  };
}

export type Discovery = {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
  end_session_endpoint?: string;
  token_endpoint_auth_methods_supported?: string[];
};

const TTL_MS = 10 * 60 * 1000;
let discoveryCache: { issuer: string; at: number; value: Discovery } | null =
  null;
let jwksCache: {
  uri: string;
  at: number;
  value: ReturnType<typeof createLocalJWKSet>;
} | null = null;

/** Tests swap the issuer between cases; production never calls this. */
export function resetAdmetosCaches() {
  discoveryCache = null;
  jwksCache = null;
}

// Every call to the issuer goes through admetosFetch (convex/_admetosBus.ts),
// the same helper the Convex side uses: a 10 second deadline, a W3C
// `traceparent`, and one log line naming the call and its trace, so a failed
// sign-in can be found in Admetos's logs. One trace covers the calls of one
// sign-in (discovery, then the token exchange).
async function fetchJson(url: string, traceId = newTraceId()): Promise<unknown> {
  const res = await admetosFetch(fetch, url, { cache: "no-store" }, traceId);
  if (!res.ok) throw new Error(`${url} answered ${res.status}`);
  return await res.json();
}

export async function discover(
  config: Pick<AdmetosConfig, "issuer">,
  traceId?: string,
): Promise<Discovery> {
  const now = Date.now();
  if (
    discoveryCache &&
    discoveryCache.issuer === config.issuer &&
    now - discoveryCache.at < TTL_MS
  ) {
    return discoveryCache.value;
  }
  const doc = (await fetchJson(
    `${config.issuer}/.well-known/openid-configuration`,
    traceId,
  )) as Discovery;
  // OIDC Discovery §4.3: the document must name the issuer we asked. A
  // mismatch means the URL was redirected or misconfigured; trusting it would
  // let a different issuer's tokens through.
  if (doc.issuer?.replace(/\/+$/, "") !== config.issuer) {
    throw new Error("discovery issuer does not match ADMETOS_ISSUER");
  }
  discoveryCache = { issuer: config.issuer, at: now, value: doc };
  return doc;
}

export async function keySet(
  discovery: Discovery,
  forceReload = false,
  traceId?: string,
) {
  const now = Date.now();
  if (
    !forceReload &&
    jwksCache &&
    jwksCache.uri === discovery.jwks_uri &&
    now - jwksCache.at < TTL_MS
  ) {
    return jwksCache.value;
  }
  const jwks = (await fetchJson(discovery.jwks_uri, traceId)) as JSONWebKeySet;
  const value = createLocalJWKSet(jwks);
  jwksCache = { uri: discovery.jwks_uri, at: now, value };
  return value;
}

async function verifySigned(
  token: string,
  config: AdmetosConfig,
  typ?: string,
): Promise<JWTPayload> {
  const discovery = await discover(config);
  const options = {
    issuer: discovery.issuer,
    audience: config.clientId,
    algorithms: ALGORITHMS,
    ...(typ ? { typ } : {}),
  };
  try {
    return (await jwtVerify(token, await keySet(discovery), options)).payload;
  } catch (err) {
    // One reload covers a key rotation that happened inside the cache window.
    if ((err as { code?: string }).code !== "ERR_JWKS_NO_MATCHING_KEY") {
      throw err;
    }
    return (await jwtVerify(token, await keySet(discovery, true), options))
      .payload;
  }
}

/** A token that verified cryptographically but fails a protocol rule. */
function invalid(message: string) {
  return Object.assign(new Error(message), { code: "ERR_ADMETOS_TOKEN_INVALID" });
}

function parseOrg(value: unknown): AdmetosOrg | undefined {
  if (!value || typeof value !== "object") return undefined;
  const o = value as Record<string, unknown>;
  if (
    typeof o.id !== "string" ||
    typeof o.slug !== "string" ||
    typeof o.name !== "string" ||
    (o.role !== "owner" && o.role !== "admin" && o.role !== "member")
  ) {
    return undefined;
  }
  return { id: o.id, slug: o.slug, name: o.name, role: o.role };
}

/**
 * Verify an ID token: signature against the JWKS, `iss`, `aud`, `exp`, and —
 * when the token answers a sign-in we started — the nonce we stored.
 */
export async function verifyIdToken(
  idToken: string,
  config: AdmetosConfig,
  expect: { nonce?: string; sub?: string },
): Promise<JWTPayload & { sub: string; exp: number }> {
  const payload = await verifySigned(idToken, config);
  if (typeof payload.sub !== "string" || !payload.sub) {
    throw invalid("id token has no subject");
  }
  if (typeof payload.exp !== "number") throw invalid("id token has no exp");
  if (expect.nonce !== undefined && payload.nonce !== expect.nonce) {
    throw invalid("id token nonce mismatch");
  }
  if (expect.sub !== undefined && payload.sub !== expect.sub) {
    throw invalid("id token subject changed");
  }
  // Core §3.1.3.7: with several audiences, azp must be us.
  if (payload.azp !== undefined && payload.azp !== config.clientId) {
    throw invalid("id token azp mismatch");
  }
  return payload as JWTPayload & { sub: string; exp: number };
}

/** OIDC Back-Channel Logout 1.0 §2.6. Returns the session to end. */
export async function verifyLogoutToken(
  logoutToken: string,
  config: AdmetosConfig,
): Promise<{ sid: string; sub?: string }> {
  const payload = await verifySigned(logoutToken, config, "logout+jwt");
  const events = payload.events as Record<string, unknown> | undefined;
  if (!events || typeof events !== "object" || !(BACKCHANNEL_EVENT in events)) {
    throw invalid("logout token lacks the back-channel logout event");
  }
  // A nonce marks an ID token; accepting one here would let an ID token be
  // replayed as a logout.
  if ("nonce" in payload) throw invalid("logout token carries a nonce");
  if (typeof payload.iat !== "number") throw invalid("logout token has no iat");
  // Sessions are keyed by sid; a sub-only logout has nothing to match.
  if (typeof payload.sid !== "string" || !payload.sid) {
    throw invalid("logout token has no sid");
  }
  return {
    sid: payload.sid,
    sub: typeof payload.sub === "string" ? payload.sub : undefined,
  };
}

export class TokenEndpointError extends Error {
  constructor(readonly status: number) {
    super(`token endpoint answered ${status}`);
  }
}

/**
 * Whether a failed refresh means the grant is gone (sign the person out) as
 * opposed to the issuer being briefly unreachable (keep the session, retry).
 */
export function grantIsDead(err: unknown): boolean {
  if (err instanceof TokenEndpointError) {
    return err.status >= 400 && err.status < 500;
  }
  const code = (err as { code?: unknown })?.code;
  // jose's verification failures all carry an ERR_* code.
  return typeof code === "string" && code.startsWith("ERR_");
}

type TokenResponse = {
  id_token?: string;
  refresh_token?: string;
  access_token?: string;
};

async function tokenRequest(
  config: AdmetosConfig,
  params: Record<string, string>,
): Promise<TokenResponse> {
  const traceId = newTraceId();
  const discovery = await discover(config, traceId);
  const body = new URLSearchParams(params);
  const headers: Record<string, string> = {
    "content-type": "application/x-www-form-urlencoded",
    accept: "application/json",
  };
  const methods = discovery.token_endpoint_auth_methods_supported;
  if (!config.clientSecret) {
    body.set("client_id", config.clientId);
  } else if (methods && !methods.includes("client_secret_basic")) {
    body.set("client_id", config.clientId);
    body.set("client_secret", config.clientSecret);
  } else {
    // RFC 6749 §2.3.1: form-encode each half before base64.
    const id = encodeURIComponent(config.clientId);
    const secret = encodeURIComponent(config.clientSecret);
    headers.authorization = `Basic ${btoa(`${id}:${secret}`)}`;
  }
  const res = await admetosFetch(
    fetch,
    discovery.token_endpoint,
    { method: "POST", headers, body, cache: "no-store" },
    traceId,
  );
  if (!res.ok) throw new TokenEndpointError(res.status);
  return (await res.json()) as TokenResponse;
}

export async function exchangeCode(
  config: AdmetosConfig,
  args: { code: string; verifier: string; redirectUri: string },
) {
  return await tokenRequest(config, {
    grant_type: "authorization_code",
    code: args.code,
    code_verifier: args.verifier,
    redirect_uri: args.redirectUri,
  });
}

export async function refreshTokens(
  config: AdmetosConfig,
  refreshToken: string,
) {
  return await tokenRequest(config, {
    grant_type: "refresh_token",
    refresh_token: refreshToken,
  });
}

/** Build the session from a verified ID token (and the tokens beside it). */
export function sessionFrom(
  idToken: string,
  claims: JWTPayload & { sub: string; exp: number },
  refreshToken: string | undefined,
): AdmetosSession {
  const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
  return {
    sub: claims.sub,
    sid: str(claims.sid),
    name: str(claims.name),
    givenName: str(claims.given_name),
    email: str(claims.email),
    picture: str(claims.picture),
    org: parseOrg(claims.org),
    idToken,
    idTokenExp: claims.exp,
    refreshToken,
  };
}

export function randomToken(bytes = 32): string {
  const buf = crypto.getRandomValues(new Uint8Array(bytes));
  return base64url(buf);
}

function base64url(buf: Uint8Array): string {
  let s = "";
  for (const b of buf) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export async function pkceChallenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(verifier),
  );
  return base64url(new Uint8Array(digest));
}

/** Same-origin relative paths only; anything else goes to the default. */
export function safeReturnTo(value: string | null, fallback: string): string {
  if (!value || !value.startsWith("/") || value.startsWith("//")) {
    return fallback;
  }
  if (value.includes("\\")) return fallback;
  return value;
}
