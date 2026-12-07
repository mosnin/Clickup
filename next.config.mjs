import withSerwistInit from "@serwist/next";
import {
  convexSiteOrigin,
  securityHeaders,
} from "./src/lib/security-headers.mjs";

const withSerwist = withSerwistInit({
  swSrc: "src/app/sw.ts",
  swDest: "public/sw.js",
  cacheOnNavigation: true,
  reloadOnOnline: true,
});

/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  // Next 308s `/oauth/token/` → `/oauth/token` and many OAuth clients
  // drop the POST body. Middleware rewrites those paths instead; this
  // stops Next from issuing the 308 after `next()`.
  skipTrailingSlashRedirect: true,
  outputFileTracingIncludes: {
    "/skills/operate/*": ["./plugins/operate/skills/**"],
  },
  // CSP, HSTS, nosniff, referrer policy and frame-ancestors on every response
  // (src/lib/security-headers.mjs says what each origin in the policy is for).
  async headers() {
    return [
      {
        source: "/:path*",
        headers: securityHeaders(process.env, {
          dev: process.env.NODE_ENV !== "production",
        }),
      },
    ];
  },
  // The webhook endpoint Operate's Admetos manifest declares
  // (public/.well-known/admetos-app.json, `events.subscribes`) lives on
  // operate.to; the receiver is the Convex HTTP route.
  async rewrites() {
    const site = convexSiteOrigin(process.env);
    return site
      ? [{ source: "/admetos/events", destination: `${site}/admetos/events` }]
      : [];
  },
  images: {
    remotePatterns: [
      { protocol: "https", hostname: "img.clerk.com" },
      { protocol: "https", hostname: "images.clerk.dev" },
    ],
  },
};

export default withSerwist(nextConfig);
