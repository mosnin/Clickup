import type { AuthConfig } from "convex/server";

// Convex reads this file to know which issuers' JWTs to accept.
//
// Clerk: set up a JWT template named "convex" in the Clerk dashboard
// (Clerk -> JWT Templates -> New template -> Convex preset), then put the
// Frontend API URL in NEXT_PUBLIC_CLERK_FRONTEND_API_URL.
//
// Admetos: a standard OIDC issuer. Convex fetches its discovery document and
// JWKS and accepts ID tokens whose `aud` is Operate's client id. Set both on
// the Convex deployment (`npx convex env set ADMETOS_ISSUER ...`); with
// ADMETOS_ISSUER unset the provider is simply absent.
// Convex refuses a push whose auth config reads an unset variable, so the
// optional ones are read through a guard: unset means the provider is absent.
function optionalEnv(name: string): string | undefined {
  try {
    return process.env[name] || undefined;
  } catch {
    return undefined;
  }
}

const admetosIssuer = optionalEnv("ADMETOS_ISSUER")?.replace(/\/+$/, "");
const clerkDomain = process.env.NEXT_PUBLIC_CLERK_FRONTEND_API_URL;

export default {
  providers: [
    // Kept unconditionally unless Admetos is configured and Clerk is not, so
    // a Clerk-only deployment reads exactly as it always has.
    ...(clerkDomain || !admetosIssuer
      ? [{ domain: clerkDomain!, applicationID: "convex" }]
      : []),
    ...(admetosIssuer
      ? [
          {
            domain: admetosIssuer,
            applicationID: optionalEnv("ADMETOS_CLIENT_ID") ?? "operate",
          },
        ]
      : []),
  ],
} satisfies AuthConfig;
