import { jwtVerify, type JWTPayload } from "jose";
import { ConvexError } from "convex/values";
import {
  ADMETOS_AGENT_SCOPES,
  ADMETOS_APP_AUDIENCE,
  MIN_AGENT_TOKEN_SECRET_LENGTH,
} from "@convex/_admetos";
import { discover, keySet } from "./oidc";
import { registerAgentToken } from "./agent-registry";

// Admetos agent tokens on /api/mcp (Admetos ADR 0011, specs/tokens.md
// "Agent tokens"). An agent Govern vouches for presents a 5-minute ES256
// `at+jwt` signed by Accounts; this file is the offline check, matching
// `verifyAgentToken` in @admetos/sdk (reimplemented with jose because the
// platform package lives in another repository), then the hand-off to Convex
// that turns the verified claims into an Operate agent (convex/admetosAgents.ts).
//
// Off unless ADMETOS_ISSUER and ADMETOS_AGENT_TOKEN_SECRET are both set: then
// a JWT bearer is refused and `cua_` keys work exactly as before.

const AGENT_SUBJECT_PREFIX = "agent:";
const AGENT_ROLE = "agent";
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

function refuse(message: string): never {
  throw new AgentTokenRefusal(401, "invalid_token", message);
}

/**
 * Verify an agent token offline: ES256 against the issuer's JWKS (from
 * discovery, cached), `iss`, this app's audience alone, `exp`, `typ: at+jwt`,
 * a lifetime no longer than agent tokens are issued for, and the agent shape.
 * A person's token is refused by name. Scopes are narrowed to Operate's.
 */
export async function verifyAgentToken(
  token: string,
  config: AgentTokenConfig,
): Promise<VerifiedAgentToken> {
  let payload: JWTPayload;
  try {
    const discovery = await discover({ issuer: config.issuer });
    const options = {
      issuer: discovery.issuer,
      audience: config.audience,
      algorithms: ["ES256"],
      typ: "at+jwt",
      clockTolerance: 30,
    };
    try {
      payload = (await jwtVerify(token, await keySet(discovery), options))
        .payload;
    } catch (err) {
      // One reload covers a key rotation inside the cache window.
      if ((err as { code?: string }).code !== "ERR_JWKS_NO_MATCHING_KEY") {
        throw err;
      }
      payload = (await jwtVerify(token, await keySet(discovery, true), options))
        .payload;
    }
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (typeof code === "string" && code.startsWith("ERR_")) {
      refuse(
        code === "ERR_JWT_EXPIRED"
          ? "The agent token has expired"
          : "The agent token did not verify",
      );
    }
    throw new AgentTokenRefusal(
      503,
      "temporarily_unavailable",
      "Could not reach the Admetos issuer",
    );
  }

  if (!isAgentToken(payload as { sub?: unknown; org?: unknown })) {
    refuse(
      "This is a person's token. /api/mcp accepts agent tokens and Operate agent keys only.",
    );
  }
  if (
    typeof payload.exp !== "number" ||
    typeof payload.iat !== "number" ||
    payload.exp - payload.iat > AGENT_TOKEN_TTL_SECONDS
  ) {
    refuse("Agent token lifetime out of bounds");
  }
  if (Array.isArray(payload.aud) && payload.aud.length !== 1) {
    refuse("An agent token names exactly one audience");
  }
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

  const granted = new Set(scope.split(/\s+/));
  const scopes = ADMETOS_AGENT_SCOPES.filter((s) => granted.has(s));
  if (scopes.length === 0) {
    throw new AgentTokenRefusal(
      403,
      "insufficient_scope",
      `The agent token grants none of ${ADMETOS_AGENT_SCOPES.join(", ")}`,
    );
  }

  return {
    orgId: org.id,
    agent: { id: agent.id, name: agent.name.trim() },
    scopes,
    expiresAt: payload.exp * 1000,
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
 * Hand verified claims to Convex: map the org to its workspace, find or
 * provision the agent, and register the token's hash so the token itself is
 * accepted as the agent's credential until it expires.
 */
export async function registerVerifiedAgentToken(
  token: string,
  claims: VerifiedAgentToken,
  config: AgentTokenConfig,
): Promise<void> {
  const tokenHash = await sha256Hex(token);
  const now = Date.now();
  const known = registered.get(tokenHash);
  if (known !== undefined && known > now) return;
  try {
    await registerAgentToken({
      secret: config.secret,
      tokenHash,
      expiresAt: claims.expiresAt,
      orgId: claims.orgId,
      agentId: claims.agent.id,
      agentName: claims.agent.name,
      scopes: claims.scopes,
    });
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
      "Could not register the agent token",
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

/**
 * The MCP route's gate for JWT bearers. Returns null to let the request
 * through (not a JWT, or a verified and registered agent token), or the
 * refusal to send. Operate keys never reach the verifier.
 */
export async function admetosAgentTokenGate(
  req: Request,
): Promise<Response | null> {
  const header = req.headers.get("authorization") ?? "";
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
  const token = match?.[1];
  if (!token || !looksLikeJwt(token)) return null;
  const config = agentTokenConfig();
  if (!config) {
    return refusalResponse(
      new AgentTokenRefusal(
        401,
        "invalid_token",
        "This deployment does not accept Admetos agent tokens",
      ),
    );
  }
  try {
    const claims = await verifyAgentToken(token, config);
    await registerVerifiedAgentToken(token, claims, config);
    return null;
  } catch (err) {
    if (err instanceof AgentTokenRefusal) return refusalResponse(err);
    throw err;
  }
}
