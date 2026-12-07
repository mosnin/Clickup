import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { clerkMiddleware, createRouteMatcher } from "@clerk/nextjs/server";
import { AUTH_PROVIDER } from "@/lib/auth-provider";
import { SESSION_COOKIE, openSession } from "@/lib/admetos/session";

const isProtectedRoute = createRouteMatcher([
  "/dashboard(.*)",
  "/onboarding(.*)",
  "/invite(.*)",
  // The Chat dashboard is a second logged-in shell, not a page inside the
  // first, so it needs its own entry here.
  "/chat(.*)",
]);

// Routes that authenticate themselves and must never be touched by Clerk.
//
// /api/mcp carries an agent API key as its bearer token (`cua_…`), verified
// against Convex by the route itself. Running clerkMiddleware over it made two
// systems interpret one token: Clerk found a non-JWT where a session token
// should be and emitted "invalid JWT" diagnostics on requests that were
// authenticating perfectly well. That noise is what made a transport outage
// look like a credential problem. Same reasoning for the x402 endpoint, which
// authenticates with a signed payment authorization.
const isSelfAuthenticated = createRouteMatcher(["/api/mcp", "/api/x402"]);

const clerk = clerkMiddleware(async (auth, req) => {
  if (isProtectedRoute(req)) {
    await auth.protect();
  }
});

// Admetos: the session is an encrypted cookie, so protecting a route is
// opening it. Clerk's middleware never runs in this mode — it would demand
// Clerk keys a deployment on Admetos does not have.
async function admetos(req: NextRequest) {
  if (!isProtectedRoute(req)) return NextResponse.next();
  const session = await openSession(
    req.cookies.get(SESSION_COOKIE)?.value,
    process.env.ADMETOS_SESSION_SECRET,
  );
  if (session) return NextResponse.next();
  const signIn = new URL("/sign-in", req.nextUrl.origin);
  signIn.searchParams.set(
    "redirect_url",
    `${req.nextUrl.pathname}${req.nextUrl.search}`,
  );
  return NextResponse.redirect(signIn);
}

export default function middleware(req: NextRequest, event: never) {
  if (isSelfAuthenticated(req)) return NextResponse.next();
  if (AUTH_PROVIDER === "admetos") return admetos(req);
  return clerk(req, event);
}

export const config = {
  matcher: [
    // Run on every route except Next.js internals and static assets.
    "/((?!_next|.*\\..*|favicon.ico).*)",
    "/(api|trpc)(.*)",
  ],
};
