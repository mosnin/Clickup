import { ConvexHttpClient } from "convex/browser";
import { api } from "@convex/_generated/api";

// The back-channel logout deny-list, erased people (ADR 0020) and retired
// signing keys (ADR 0028) live in Convex (users.ts, admetosInbound.ts).
// Isolated here so the routes stay testable offline without a deployment.

function client() {
  const url = process.env.NEXT_PUBLIC_CONVEX_URL;
  if (!url) throw new Error("NEXT_PUBLIC_CONVEX_URL is not configured");
  return new ConvexHttpClient(url);
}

export async function revokeSession(sid: string, sub: string | undefined) {
  const secret = process.env.ADMETOS_BACKCHANNEL_SECRET;
  if (!secret) throw new Error("ADMETOS_BACKCHANNEL_SECRET is not configured");
  await client().mutation(api.users.revokeAdmetosSession, { secret, sid, sub });
}

/** The sid was logged out, or the person behind `sub` erased their account. */
export async function isSessionRevoked(
  sid: string | undefined,
  sub: string,
): Promise<boolean> {
  return await client().query(api.users.isAdmetosSessionRevoked, { sid, sub });
}

/** Admetos retired this signing key at once (signing_key.retired). */
export async function isSigningKeyRetired(kid: string): Promise<boolean> {
  return await client().query(api.users.isAdmetosSigningKeyRetired, { kid });
}
