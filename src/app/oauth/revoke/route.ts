import { api } from "@convex/_generated/api";
import {
  oauthConvexClient,
  oauthCorsHeaders,
  oauthFields,
  oauthOptions,
  oauthPostOnly,
  operateRequestCredential,
} from "@/lib/oauth-server";
import { bodyTooLarge, cappedRequest, OAUTH_BODY_CAP } from "@/lib/rate-limit";

// RFC 7009 §2.2: the answer is 200 with an empty body whether or not the
// token existed, and the same for a token that was already dead. An
// unrecognised token is defined by the RFC as a successful revocation, and
// saying otherwise would turn this endpoint into an oracle for which tokens
// are live. So every path below ends at the same response, including a body
// that will not parse and a backend that refuses: a client disconnecting has
// already thrown its copy of the token away, and a non-200 would leave it
// stuck retrying a disconnect it cannot complete. Whatever went wrong is our
// problem to see in logs, not the client's to handle.
export async function POST(original: Request) {
  // A few form fields at most (ADR 0062): a larger body is never read.
  const request = await cappedRequest(original, OAUTH_BODY_CAP);
  if (!request) return bodyTooLarge(oauthCorsHeaders(original));
  const field = await oauthFields(request);
  const token = operateRequestCredential(request, [
    field("token"),
    field("access_token"),
    field("api_key"),
  ]);
  if (token) {
    try {
      await oauthConvexClient().mutation(api.oauth.revokeToken, { token });
    } catch {
      // Deliberately swallowed. See above.
    }
  }
  return new Response(null, {
    status: 200,
    headers: { "Cache-Control": "no-store", ...oauthCorsHeaders(request) },
  });
}

export function GET(request: Request) {
  return oauthPostOnly(request);
}

export function OPTIONS(request: Request) {
  return oauthOptions(request);
}
