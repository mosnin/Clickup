import { ConvexHttpClient } from "convex/browser";
import { api } from "@convex/_generated/api";

// The back-channel logout deny-list lives in Convex (users.ts). Isolated here
// so the routes stay testable offline without a deployment.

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

export async function isSessionRevoked(sid: string): Promise<boolean> {
  return await client().query(api.users.isAdmetosSessionRevoked, { sid });
}
