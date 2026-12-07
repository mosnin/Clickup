import { cookies } from "next/headers";
import { auth, currentUser } from "@clerk/nextjs/server";
import { AUTH_PROVIDER } from "@/lib/auth-provider";
import { SESSION_COOKIE, openSession } from "@/lib/admetos/session";

// The server half of the identity facade (the client half is identity.tsx).
// Server components and route handlers ask here who is signed in; only this
// file knows whether the answer comes from Clerk or the Admetos cookie.

async function admetosSession() {
  const store = await cookies();
  return await openSession(
    store.get(SESSION_COOKIE)?.value,
    process.env.ADMETOS_SESSION_SECRET,
  );
}

/** The signed-in subject (Convex `identity.subject`), or null. */
export async function getServerUserId(): Promise<string | null> {
  if (AUTH_PROVIDER === "admetos") return (await admetosSession())?.sub ?? null;
  const { userId } = await auth();
  return userId;
}

/** First name for a greeting; only fetched where a page actually says it. */
export async function getServerFirstName(): Promise<string | null> {
  if (AUTH_PROVIDER === "admetos") {
    const session = await admetosSession();
    return session?.givenName ?? session?.name?.split(/\s+/)[0] ?? null;
  }
  const user = await currentUser();
  return user?.firstName ?? null;
}

/**
 * A token Convex accepts for this user, for server-side calls made as them.
 * Admetos: the session's ID token while it is still valid (the client's token
 * route is what refreshes it); null once it has lapsed.
 */
export async function getServerConvexToken(): Promise<string | null> {
  if (AUTH_PROVIDER === "admetos") {
    const session = await admetosSession();
    if (!session) return null;
    return session.idTokenExp > Math.floor(Date.now() / 1000) + 30
      ? session.idToken
      : null;
  }
  const { getToken } = await auth();
  return await getToken({ template: "convex" });
}
