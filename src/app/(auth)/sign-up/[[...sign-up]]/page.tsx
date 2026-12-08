import type { Metadata } from "next";
import { SignUp } from "@clerk/nextjs";
import { authAppearance } from "../../clerk-appearance";
import { AdmetosSignIn } from "../../admetos-sign-in";
import { AUTH_PROVIDER } from "@/lib/auth-provider";

export const metadata: Metadata = { title: "Sign up" };

// Redirects are baked in (env can still override) so a host without the
// NEXT_PUBLIC_CLERK_*_REDIRECT_URL vars never bounces new users back to
// the marketing home: sign-up lands in onboarding, sign-in in the app.
export default async function SignUpPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  if (AUTH_PROVIDER === "admetos") {
    return <AdmetosSignIn searchParams={searchParams} fallback="/onboarding" />;
  }
  return (
    <SignUp
      fallbackRedirectUrl={
        process.env.NEXT_PUBLIC_CLERK_SIGN_UP_FALLBACK_REDIRECT_URL ??
        "/onboarding"
      }
      signInFallbackRedirectUrl={
        process.env.NEXT_PUBLIC_CLERK_SIGN_IN_FALLBACK_REDIRECT_URL ??
        "/dashboard"
      }
      appearance={authAppearance}
    />
  );
}
