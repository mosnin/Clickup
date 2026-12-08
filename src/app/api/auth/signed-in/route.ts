import { NextResponse, type NextRequest } from "next/server";
import { preloaderCookie } from "@/components/preloader/flag";

export const dynamic = "force-dynamic";

// Where Clerk's hosted sign-in lands (it has no callback of ours): sets the
// one-shot "just signed in" flag the dashboard shell's preloader reads, then
// continues to the app. The cookie carries no identity and expires in 60s.
// `next` may only name a path on this origin, never another host.
export function GET(req: NextRequest) {
  const next = req.nextUrl.searchParams.get("next") ?? "/dashboard";
  const path = next.startsWith("/") && !next.startsWith("//") ? next : "/dashboard";
  const res = NextResponse.redirect(new URL(path, req.nextUrl.origin), 303);
  res.cookies.set(preloaderCookie);
  return res;
}
