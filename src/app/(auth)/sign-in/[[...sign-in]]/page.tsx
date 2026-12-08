import type { Metadata } from "next";
import { SignIn } from "@clerk/nextjs";
import { authAppearance } from "../../clerk-appearance";
import { AdmetosSignIn } from "../../admetos-sign-in";
import { AUTH_PROVIDER } from "@/lib/auth-provider";

export const metadata: Metadata = { title: "Log in" };

// Redirects are baked in (env can still override) so a host without the
// NEXT_PUBLIC_CLERK_*_REDIRECT_URL vars never bounces users back to the
// marketing home: sign-in lands in the app, sign-up in onboarding.
export default async function SignInPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  if (AUTH_PROVIDER === "admetos") {
    return <AdmetosSignIn searchParams={searchParams} fallback="/dashboard" />;
  }
  return (
    <SignIn
      fallbackRedirectUrl={
        process.env.NEXT_PUBLIC_CLERK_SIGN_IN_FALLBACK_REDIRECT_URL ??
        // Through the one-shot preloader flag, then the app.
        "/api/auth/signed-in?next=/dashboard"
      }
      signUpFallbackRedirectUrl={
        process.env.NEXT_PUBLIC_CLERK_SIGN_UP_FALLBACK_REDIRECT_URL ??
        "/onboarding"
      }
      appearance={authAppearance}
    />
  );
}
