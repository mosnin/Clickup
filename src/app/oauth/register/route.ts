import { createHash } from "node:crypto";
import { api } from "@convex/_generated/api";
import {
  oauthConvexClient,
  oauthCorsHeaders,
  oauthError,
  oauthIssuer,
  oauthJson,
  oauthJsonObject,
  oauthOptions,
  oauthPostOnly,
  randomCredential,
} from "@/lib/oauth-server";
import {
  bodyTooLarge,
  cappedRequest,
  OAUTH_BODY_CAP,
  rateLimited,
} from "@/lib/rate-limit";
import {
  DCR_REGISTRATION_RULE,
  retryAfterSeconds,
} from "@convex/_rateLimit";

export async function POST(original: Request) {
  const request = await cappedRequest(original, OAUTH_BODY_CAP);
  if (!request) return bodyTooLarge(oauthCorsHeaders(original));
  const parsed = await oauthJsonObject(request);
  if (!parsed) {
    return oauthError(
      "invalid_client_metadata",
      "Body must be a JSON or form-encoded object",
      400,
      request,
    );
  }
  const input = parsed as {
    client_name?: string;
    redirect_uris?: string[];
  };
  if (!input.client_name || !Array.isArray(input.redirect_uris)) {
    return oauthError(
      "invalid_client_metadata",
      "A public PKCE client_name and redirect_uris are required",
      400,
      request,
    );
  }
  const clientId = randomCredential("opc");
  const source =
    request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    request.headers.get("x-real-ip")?.trim() ||
    "unknown";
  // Only the digest is persisted in the generic rate-limit table. The raw
  // address remains in infrastructure logs under the normal retention policy.
  const registrationSubject = createHash("sha256")
    .update(`oauth-dcr:${source}`)
    .digest("hex");
  try {
    await oauthConvexClient().mutation(api.oauth.registerClient, {
      clientId,
      clientName: input.client_name,
      redirectUris: input.redirect_uris,
      registrationSubject,
    });
  } catch (error) {
    const description =
      error instanceof Error ? error.message : "Client registration failed";
    if (/too many oauth client registrations/i.test(description)) {
      return rateLimited(
        retryAfterSeconds(DCR_REGISTRATION_RULE, Date.now()),
        {
          description: "Too many client registrations from this address",
          headers: oauthCorsHeaders(request),
        },
      );
    }
    // RFC 7591 §3.2.2 defines two codes here and they are not
    // interchangeable: invalid_redirect_uri says fix the URIs, and
    // invalid_client_metadata says fix something else. Answering the first
    // for a rejected client_name sent implementers hunting through their
    // redirect URIs for a fault that was never there.
    return oauthError(
      /redirect/i.test(description)
        ? "invalid_redirect_uri"
        : "invalid_client_metadata",
      description,
      400,
      request,
    );
  }
  return oauthJson(
    {
      client_id: clientId,
      // RFC 7591 §3.2.1. Seconds, not milliseconds.
      client_id_issued_at: Math.floor(Date.now() / 1000),
      client_name: input.client_name,
      redirect_uris: input.redirect_uris,
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      scope: "openid email operate:read operate:write",
      client_uri: `${oauthIssuer(request)}/plugins`,
    },
    201,
    undefined,
    request,
  );
}

export function GET(request: Request) {
  return oauthPostOnly(request);
}

export function OPTIONS(request: Request) {
  return oauthOptions(request);
}
