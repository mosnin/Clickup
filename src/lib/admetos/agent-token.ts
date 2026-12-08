import { jwtVerify, type JWTPayload } from "jose";
import { ConvexError } from "convex/values";
import {
  ADMETOS_AGENT_SCOPES,
  ADMETOS_APP_AUDIENCE,
  MIN_AGENT_TOKEN_SECRET_LENGTH,
} from "@convex/_admetos";
import { discover, issuerKeys } from "./oidc";
import { registerAgentToken, registerPersonToken } from "./agent-registry";

// Admetos access tokens on /api/mcp. Two kinds arrive, both 5-minute ES256
// `at+jwt` signed by Accounts with Operate's audience:
//
//  - An AGENT token (ADR 0011, specs/tokens.md "Agent tokens"): an agent
//    Govern vouches for, acting in its own name. Registered with Convex as an
//    Operate agent's credential (convex/admetosAgents.ts).
//  - A PERSON token (ADR 0012, the MCP gateway's exchanged token): a person's
//    AI client connected through their org's gateway. Registered with Convex
//    as that person (convex/admetosPeople.ts) and answered by the person
//    tools, which run as the person through the app's own authorization.
//
// This file is the offline check, matching `verifyAgentToken` in
// @admetos/sdk (reimplemented with jose because the platform package lives in
// another repository), then the hand-off to Convex.
//
// Off unless ADMETOS_ISSUER and ADMETOS_AGENT_TOKEN_SECRET are both set: then
// a JWT bearer is refused and `cua_` keys work exactly as before.

const AGENT_SUBJECT_PREFIX = "agent:";
const AGENT_ROLE = "agent";
/** A person's role in an org (contracts `MemberRole`). */
const PERSON_ROLES = ["owner", "admin", "member"];
const AGENT_ID = /^agt_[A-Za-z0-9_]{8,64}$/;
/** Agent tokens are issued for 300s; one claiming longer is not one. */
const AGENT_TOKEN_TTL_SECONDS = 300;

export type AgentTokenConfig = {
  issuer: string;
  audience: string;
  secret: string;
};

/** Null when this deployment does not accept Admetos agent tokens. */
export function agentTokenConfig(): AgentTokenConfig | null {
  const issuer = process.env.ADMETOS_ISSUER?.replace(/\/+$/, "");
  const secret = process.env.ADMETOS_AGENT_TOKEN_SECRET?.trim() ?? "";
  if (!issuer || secret.length < MIN_AGENT_TOKEN_SECRET_LENGTH) return null;
  return { issuer, audience: ADMETOS_APP_AUDIENCE, secret };
}

/** A compact JWS. Operate's own credentials (`cua_…`, OAuth tokens) never are. */
export function looksLikeJwt(token: string): boolean {
  return /^eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token);
}

/** Whether claims are an agent token's, by either mark (SDK `isAgentToken`). */
export function isAgentToken(claims: {
  sub?: unknown;
  org?: unknown;
}): boolean {
  const org = claims.org as { role?: unknown } | undefined;
  return (
    (typeof claims.sub === "string" &&
      claims.sub.startsWith(AGENT_SUBJECT_PREFIX)) ||
    org?.role === AGENT_ROLE
  );
}

/** Why a bearer was refused, as the HTTP answer it becomes. */
export class AgentTokenRefusal extends Error {
  constructor(
    readonly status: 401 | 403 | 503,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export type VerifiedAgentToken = {
  orgId: string;
  agent: { id: string; name: string };
  scopes: string[];
  expiresAt: number;
};

export type VerifiedPersonToken = {
  orgId: string;
  /** The Admetos subject: users.clerkId for people who sign in with Admetos. */
  subject: string;
  scopes: string[];
  expiresAt: number;
  /** Accounts' version of the membership when the token was minted (contracts MembershipVersion). */
  membershipVersion?: number;
};

export type VerifiedAdmetosToken =
  | ({ kind: "agent" } & VerifiedAgentToken)
  | ({ kind: "person" } & VerifiedPersonToken);

function refuse(message: string): never {
  throw new AgentTokenRefusal(401, "invalid_token", message);
}

/**
 * Verify an Admetos access token offline: ES256 against the issuer's JWKS
 * (from discovery, cached), `iss`, this app's audience alone, `exp`,
 * `typ: at+jwt`, a lifetime no longer than five minutes, then the shape of
 * whichever kind it is. Scopes are narrowed to Operate's.
 */
export async function verifyAdmetosToken(
  token: string,
  config: AgentTokenConfig,
  traceId?: string,
): Promise<VerifiedAdmetosToken> {
  const payload = await verifySignature(token, config, traceId);
  if (
    typeof payload.exp !== "number" ||
    typeof payload.iat !== "number" ||
    payload.exp - payload.iat > AGENT_TOKEN_TTL_SECONDS
  ) {
    refuse("Token lifetime out of bounds");
  }
  if (Array.isArray(payload.aud) && payload.aud.length !== 1) {
    refuse("A token here names exactly one audience");
  }
  if (isAgentToken(payload as { sub?: unknown; org?: unknown })) {
    return { kind: "agent", ...agentShape(payload) };
  }
  return { kind: "person", ...personShape(payload) };
}

async function verifySignature(
  token: string,
  config: AgentTokenConfig,
  traceId?: string,
): Promise<JWTPayload> {
  try {
    const discovery = await discover({ issuer: config.issuer }, traceId);
    const options = {
      issuer: discovery.issuer,
      audience: config.audience,
      algorithms: ["ES256"],
      typ: "at+jwt",
      clockTolerance: 30,
    };
    // The sign-in's key set (oidc.ts): one cache, one cooldown, and a key
    // Admetos retired is refused here as everywhere.
    return (await jwtVerify(token, issuerKeys(discovery, traceId), options))
      .payload;
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (typeof code === "string" && code.startsWith("ERR_")) {
      refuse(
        code === "ERR_JWT_EXPIRED"
          ? "The token has expired"
          : "The token did not verify",
      );
    }
    throw new AgentTokenRefusal(
      503,
      "temporarily_unavailable",
      "Could not reach the Admetos issuer",
    );
  }
}

function operateScopes(scope: unknown): string[] {
  if (typeof scope !== "string") refuse("Missing scope");
  const granted = new Set(scope.split(/\s+/));
  const scopes = ADMETOS_AGENT_SCOPES.filter((s) => granted.has(s));
  if (scopes.length === 0) {
    throw new AgentTokenRefusal(
      403,
      "insufficient_scope",
      `The token grants none of ${ADMETOS_AGENT_SCOPES.join(", ")}`,
    );
  }
  return scopes;
}

function agentShape(payload: JWTPayload): VerifiedAgentToken {
  const agent = (payload as { agent?: unknown }).agent as
    | { id?: unknown; name?: unknown }
    | undefined;
  const org = (payload as { org?: unknown }).org as
    | { id?: unknown; role?: unknown }
    | undefined;
  const scope = (payload as { scope?: unknown }).scope;
  if (
    !agent ||
    typeof agent.id !== "string" ||
    !AGENT_ID.test(agent.id) ||
    typeof agent.name !== "string" ||
    !agent.name.trim() ||
    agent.name.length > 200 ||
    payload.sub !== `${AGENT_SUBJECT_PREFIX}${agent.id}` ||
    !org ||
    typeof org.id !== "string" ||
    !org.id ||
    org.role !== AGENT_ROLE ||
    typeof payload.jti !== "string" ||
    payload.jti.length < 8 ||
    typeof scope !== "string" ||
    "act" in payload ||
    "sid" in payload
  ) {
    refuse("Not an agent token");
  }
  return {
    orgId: org.id,
    agent: { id: agent.id, name: agent.name.trim() },
    scopes: operateScopes(scope),
    expiresAt: payload.exp! * 1000,
  };
}

/**
 * A person's access token (contracts `AccessTokenClaims`): `sub` the person,
 * `org` their current membership with a person's role. A delegated token
 * (`act`: an agent acting for the person) is not one: an agent acts here in
 * its own name, with its own agent token.
 */
function personShape(payload: JWTPayload): VerifiedPersonToken {
  const org = (payload as { org?: unknown }).org as
    | { id?: unknown; role?: unknown; membershipVersion?: unknown }
    | undefined;
  if (
    typeof payload.sub !== "string" ||
    !payload.sub ||
    payload.sub.length > 200 ||
    payload.sub.startsWith(AGENT_SUBJECT_PREFIX) ||
    !org ||
    typeof org.id !== "string" ||
    !org.id ||
    typeof org.role !== "string" ||
    !PERSON_ROLES.includes(org.role) ||
    typeof payload.jti !== "string" ||
    payload.jti.length < 8 ||
    typeof (payload as { client_id?: unknown }).client_id !== "string" ||
    "agent" in payload ||
    "act" in payload
  ) {
    refuse("Not a person's access token");
  }
  return {
    orgId: org.id,
    subject: payload.sub,
    scopes: operateScopes((payload as { scope?: unknown }).scope),
    expiresAt: payload.exp! * 1000,
    ...(typeof org.membershipVersion === "number" &&
    Number.isSafeInteger(org.membershipVersion) &&
    org.membershipVersion >= 1
      ? { membershipVersion: org.membershipVersion }
      : {}),
  };
}

async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(input),
  );
  return Array.from(new Uint8Array(digest), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}

// Tokens already registered in this warm instance, by hash → expiry (ms). An
// agent reuses one token for a burst of calls; registering it once is enough.
const registered = new Map<string, number>();
const REGISTERED_CAP = 2000;

/** Tests start each case cold. */
export function resetAgentTokenCache() {
  registered.clear();
}

/**
 * Hand verified claims to Convex: map the org to its workspace, then either
 * find or provision the agent, or find the person and their membership, and
 * register the token's hash so the token itself is accepted as that
 * principal's credential until it expires.
 */
export async function registerVerifiedToken(
  token: string,
  claims: VerifiedAdmetosToken,
  config: AgentTokenConfig,
): Promise<void> {
  const tokenHash = await sha256Hex(token);
  const now = Date.now();
  const known = registered.get(tokenHash);
  if (known !== undefined && known > now) return;
  try {
    if (claims.kind === "agent") {
      await registerAgentToken({
        secret: config.secret,
        tokenHash,
        expiresAt: claims.expiresAt,
        orgId: claims.orgId,
        agentId: claims.agent.id,
        agentName: claims.agent.name,
        scopes: claims.scopes,
      });
    } else {
      await registerPersonToken({
        secret: config.secret,
        tokenHash,
        expiresAt: claims.expiresAt,
        orgId: claims.orgId,
        subject: claims.subject,
        scopes: claims.scopes,
        ...(claims.membershipVersion === undefined
          ? {}
          : { membershipVersion: claims.membershipVersion }),
      });
    }
  } catch (err) {
    if (err instanceof ConvexError) {
      const data = err.data as { code?: unknown; message?: unknown } | string;
      const code =
        typeof data === "object" && typeof data.code === "string"
          ? data.code
          : "access_denied";
      const message =
        typeof data === "string"
          ? data
          : typeof data.message === "string"
            ? data.message
            : "Refused";
      if (code === "forbidden" || code === "invalid_request") {
        // Our own secret or claims were refused: a deployment problem, not
        // the agent's. Never echo the detail.
        throw new AgentTokenRefusal(
          503,
          "temporarily_unavailable",
          "Agent tokens are misconfigured on this deployment",
        );
      }
      throw new AgentTokenRefusal(403, code, message);
    }
    throw new AgentTokenRefusal(
      503,
      "temporarily_unavailable",
      "Could not register the token",
    );
  }
  if (registered.size >= REGISTERED_CAP) {
    for (const [hash, exp] of registered) {
      if (exp <= now) registered.delete(hash);
    }
    if (registered.size >= REGISTERED_CAP) registered.clear();
  }
  registered.set(tokenHash, claims.expiresAt);
}

function refusalResponse(refusal: AgentTokenRefusal): Response {
  const headers = new Headers({ "content-type": "application/json" });
  if (refusal.status === 401 || refusal.code === "insufficient_scope") {
    const description = refusal.message.replace(/["\\]/g, "");
    headers.set(
      "WWW-Authenticate",
      `Bearer error="${refusal.code}", error_description="${description}"`,
    );
  }
  return new Response(
    JSON.stringify({
      error: refusal.code,
      error_description: refusal.message,
    }),
    { status: refusal.status, headers },
  );
}

/** What the MCP route does with a request, by its bearer. */
export type AdmetosGate =
  /** Not a JWT: an Operate key or OAuth token, on its own path. */
  | { kind: "operate" }
  /** A verified, registered agent token: the agent tools. */
  | { kind: "agent" }
  /** A verified, registered person token: the person tools. */
  | { kind: "person" }
  | { kind: "refused"; response: Response };

/**
 * The MCP route's gate for JWT bearers. Operate keys never reach the
 * verifier; an Admetos token is verified, registered, and sorted by kind.
 * A fetch of the issuer's keys goes out on `traceId`, the request's trace.
 */
export async function admetosTokenGate(
  req: Request,
  traceId?: string,
): Promise<AdmetosGate> {
  const header = req.headers.get("authorization") ?? "";
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
  const token = match?.[1];
  if (!token || !looksLikeJwt(token)) return { kind: "operate" };
  const config = agentTokenConfig();
  if (!config) {
    return {
      kind: "refused",
      response: refusalResponse(
        new AgentTokenRefusal(
          401,
          "invalid_token",
          "This deployment does not accept Admetos tokens",
        ),
      ),
    };
  }
  try {
    const claims = await verifyAdmetosToken(token, config, traceId);
    await registerVerifiedToken(token, claims, config);
    return { kind: claims.kind };
  } catch (err) {
    if (err instanceof AgentTokenRefusal) {
      return { kind: "refused", response: refusalResponse(err) };
    }
    throw err;
  }
}
