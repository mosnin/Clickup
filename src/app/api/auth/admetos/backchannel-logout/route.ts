import { NextResponse, type NextRequest } from "next/server";
import { admetosConfig, verifyLogoutToken } from "@/lib/admetos/oidc";
import { revokeSession } from "@/lib/admetos/revocations";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NO_STORE = { "cache-control": "no-store" };

// OIDC Back-Channel Logout 1.0: the issuer POSTs a signed logout token when a
// session ends anywhere in the ecosystem. Sessions here are cookies the
// server cannot reach, so ending one means deny-listing its sid; the token
// route then refuses to mint for it.
export async function POST(req: NextRequest) {
  const config = admetosConfig();
  if (!config) {
    return NextResponse.json(
      { error: "admetos_unconfigured" },
      { status: 503, headers: NO_STORE },
    );
  }
  let logoutToken: string | null = null;
  try {
    logoutToken = (await req.formData()).get("logout_token") as string | null;
  } catch {
    logoutToken = null;
  }
  if (!logoutToken || typeof logoutToken !== "string") {
    return NextResponse.json(
      { error: "invalid_request" },
      { status: 400, headers: NO_STORE },
    );
  }

  let target;
  try {
    target = await verifyLogoutToken(logoutToken, config);
  } catch {
    return NextResponse.json(
      { error: "invalid_request" },
      { status: 400, headers: NO_STORE },
    );
  }

  try {
    await revokeSession(target.sid, target.sub);
  } catch (err) {
    console.error("[admetos] back-channel logout could not be recorded", err);
    // A valid token whose logout could not be recorded: 501, which the spec
    // allows for this case, rather than a 200 that would claim it was done.
    return NextResponse.json(
      { error: "logout_failed" },
      { status: 501, headers: NO_STORE },
    );
  }
  return new NextResponse(null, { status: 200, headers: NO_STORE });
}
