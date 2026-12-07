"use client";

import { ReactNode } from "react";
import { ClerkProvider, useAuth } from "@clerk/nextjs";
import { ConvexProviderWithAuth, ConvexReactClient } from "convex/react";
import { ConvexProviderWithClerk } from "convex/react-clerk";
import { AUTH_PROVIDER } from "@/lib/auth-provider";
import { AdmetosSessionProvider, useAdmetosAuth } from "@/lib/identity";

const convexUrl = process.env.NEXT_PUBLIC_CONVEX_URL;

// Convex client is only constructed when the URL is set so the marketing
// site still renders before backend creds are wired in.
const convex = convexUrl ? new ConvexReactClient(convexUrl) : null;

function ClerkProviders({ children }: { children: ReactNode }) {
  return (
    <ClerkProvider>
      {convex ? (
        <ConvexProviderWithClerk client={convex} useAuth={useAuth}>
          {children}
        </ConvexProviderWithClerk>
      ) : (
        children
      )}
    </ClerkProvider>
  );
}

// Admetos: the session is an httpOnly cookie; Convex gets the ID token from
// the token route and validates it against the issuer's JWKS itself.
function AdmetosProviders({ children }: { children: ReactNode }) {
  return (
    <AdmetosSessionProvider>
      {convex ? (
        <ConvexProviderWithAuth client={convex} useAuth={useAdmetosAuth}>
          {children}
        </ConvexProviderWithAuth>
      ) : (
        children
      )}
    </AdmetosSessionProvider>
  );
}

export const Providers =
  AUTH_PROVIDER === "admetos" ? AdmetosProviders : ClerkProviders;
