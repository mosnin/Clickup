import { describe, expect, it } from "vitest";
import {
  agentsOrigin,
  clerkFrontendOrigin,
  convexSiteOrigin,
  contentSecurityPolicy,
  securityHeaders,
} from "../src/lib/security-headers.mjs";

const ENV = {
  NEXT_PUBLIC_CONVEX_URL: "https://placeholder-000.convex.cloud",
  // "clerk.example.com$" base64-encoded, the way Clerk builds a key.
  NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: `pk_live_${Buffer.from("clerk.example.com$").toString("base64")}`,
};

function directives(policy: string) {
  return new Map(
    policy.split("; ").map((part) => {
      const [name, ...values] = part.split(" ");
      return [name, values] as const;
    }),
  );
}

describe("security headers", () => {
  it("reads the Clerk Frontend API host from the publishable key or the explicit URL", () => {
    expect(clerkFrontendOrigin(ENV)).toBe("https://clerk.example.com");
    expect(
      clerkFrontendOrigin({
        ...ENV,
        NEXT_PUBLIC_CLERK_FRONTEND_API_URL: "https://auth.example.org/",
      }),
    ).toBe("https://auth.example.org");
    expect(clerkFrontendOrigin({ NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: "nope" })).toBeNull();
  });

  it("lets the app reach Convex, Clerk and Ably and nothing is framed", () => {
    const csp = directives(contentSecurityPolicy(ENV));
    const connect = csp.get("connect-src")!;
    expect(connect).toContain("https://placeholder-000.convex.cloud");
    expect(connect).toContain("wss://placeholder-000.convex.cloud");
    expect(connect).toContain("https://clerk.example.com");
    expect(connect).toContain("https://realtime.ably.io");
    expect(csp.get("script-src")).toContain("https://clerk.example.com");
    expect(csp.get("frame-src")).toContain("https://challenges.cloudflare.com");
    expect(csp.get("frame-ancestors")).toEqual(["'none'"]);
    expect(csp.get("object-src")).toEqual(["'none'"]);
    expect(csp.has("upgrade-insecure-requests")).toBe(true);
    // The OAuth consent form redirects to the client's own origin.
    expect(csp.has("form-action")).toBe(false);
  });

  it("lets the browser reach the Admetos agent layer only when the dock is on", () => {
    const off = directives(contentSecurityPolicy(ENV)).get("connect-src")!;
    expect(off.some((v) => v.includes("agents."))).toBe(false);
    const on = directives(
      contentSecurityPolicy({ ...ENV, AGENTS_PUBLIC_URL: "https://agents.example.org/base/" }),
    ).get("connect-src")!;
    expect(on).toContain("https://agents.example.org");
    expect(agentsOrigin({ AGENTS_PUBLIC_URL: "not a url" })).toBeNull();
    expect(agentsOrigin({ AGENTS_PUBLIC_URL: "javascript:alert(1)" })).toBeNull();
  });

  it("allows eval only in development", () => {
    expect(contentSecurityPolicy(ENV)).not.toContain("'unsafe-eval'");
    expect(contentSecurityPolicy(ENV, { dev: true })).toContain("'unsafe-eval'");
  });

  it("sets HSTS, nosniff and the referrer policy in production, never HSTS on dev", () => {
    const prod = new Map(securityHeaders(ENV).map((h) => [h.key, h.value]));
    expect(prod.get("Strict-Transport-Security")).toMatch(/^max-age=\d{8}/);
    expect(prod.get("X-Content-Type-Options")).toBe("nosniff");
    expect(prod.get("Referrer-Policy")).toBe("strict-origin-when-cross-origin");
    expect(prod.get("X-Frame-Options")).toBe("DENY");
    const dev = securityHeaders(ENV, { dev: true }).map((h) => h.key);
    expect(dev).not.toContain("Strict-Transport-Security");
  });

  it("is wired into next.config for every path", async () => {
    const { default: config } = await import("../next.config.mjs");
    const rules = await config.headers!();
    expect(rules[0].source).toBe("/:path*");
    expect(rules[0].headers.map((h: { key: string }) => h.key)).toContain(
      "Content-Security-Policy",
    );
  });

  it("proxies the declared Admetos webhook path to the Convex HTTP route", () => {
    expect(convexSiteOrigin(ENV)).toBe("https://placeholder-000.convex.site");
    expect(convexSiteOrigin({ NEXT_PUBLIC_CONVEX_URL: "http://127.0.0.1:3210" })).toBeNull();
    expect(
      convexSiteOrigin({ ...ENV, CONVEX_SITE_URL: "https://api.example.org/" }),
    ).toBe("https://api.example.org");
  });
});
