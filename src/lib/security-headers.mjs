// The response headers every page and route carries (next.config.mjs).
//
// Plain JS on purpose: next.config.mjs imports it, and Next loads that file
// before any TypeScript is compiled. Pure, so tests/security-headers.test.ts
// can build the policy from a given environment and read it back.
//
// The Content-Security-Policy names every origin the app really talks to and
// nothing else:
//   - Convex: the deployment's own https/wss origin (from NEXT_PUBLIC_CONVEX_URL)
//     plus *.convex.cloud / *.convex.site, where file storage URLs point.
//   - Clerk: the Frontend API host (NEXT_PUBLIC_CLERK_FRONTEND_API_URL, or the
//     host encoded in the publishable key), its dev instances, its image CDN,
//     telemetry, and Cloudflare's bot challenge, which Clerk frames on sign-up.
//   - Ably: the SSE endpoint use-ably-channel.ts opens, plus its fallbacks.
//   - The marketing hero (Unicorn Studio from jsDelivr) and the support widget
//     (Chatbase), which only the logged-out site loads.
//   - tldraw's asset CDN (fonts, icons, translations) for whiteboards.
//   - The Admetos agent layer (AGENTS_PUBLIC_URL), which the specialist dock
//     reads and streams from in the browser (src/lib/admetos/dock.ts).
//
// 'unsafe-inline' stays on script-src: the theme pre-paint script and Next's
// own bootstrap are inline, and a nonce would force every page dynamic.
// form-action is deliberately absent: the OAuth consent form answers with a
// 303 to the client's registered redirect_uri, which can be any origin, and
// Chromium applies form-action to that redirect.

/** The Clerk Frontend API origin, from the explicit URL or the publishable key. */
export function clerkFrontendOrigin(env) {
  const explicit = env.NEXT_PUBLIC_CLERK_FRONTEND_API_URL;
  if (explicit) {
    try {
      return new URL(explicit).origin;
    } catch {
      // fall through to the key
    }
  }
  const key = env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY;
  const match = key && /^pk_(?:test|live)_(.+)$/.exec(key);
  if (!match) return null;
  try {
    const host = Buffer.from(match[1], "base64").toString("utf8").replace(/\$$/, "");
    if (!/^[a-z0-9.-]+$/i.test(host)) return null;
    return `https://${host}`;
  } catch {
    return null;
  }
}

/** The Admetos agent layer's origin, when the specialist dock is on. */
export function agentsOrigin(env) {
  const url = env.AGENTS_PUBLIC_URL;
  if (!url) return null;
  try {
    const parsed = new URL(url.trim());
    return parsed.protocol === "https:" || parsed.protocol === "http:"
      ? parsed.origin
      : null;
  } catch {
    return null;
  }
}

/** The Convex deployment's https and wss origins, if one is configured. */
export function convexOrigins(env) {
  const url = env.NEXT_PUBLIC_CONVEX_URL;
  if (!url) return [];
  try {
    const parsed = new URL(url);
    const wss = `${parsed.protocol === "http:" ? "ws:" : "wss:"}//${parsed.host}`;
    return [parsed.origin, wss];
  } catch {
    return [];
  }
}

const CLERK = [
  "https://*.clerk.accounts.dev",
  "https://*.clerk.com",
  "https://challenges.cloudflare.com",
];
const CONVEX = [
  "https://*.convex.cloud",
  "wss://*.convex.cloud",
  "https://*.convex.site",
];
const ABLY = [
  "https://realtime.ably.io",
  "https://*.ably.io",
  "https://*.ably-realtime.com",
];
const UNICORN = ["https://cdn.jsdelivr.net", "https://*.unicorn.studio"];
const CHATBASE = ["https://www.chatbase.co"];
const TLDRAW = ["https://cdn.tldraw.com"];

function unique(list) {
  return [...new Set(list.filter(Boolean))];
}

/** The Content-Security-Policy value for this environment. */
export function contentSecurityPolicy(env, { dev = false } = {}) {
  const clerk = unique([clerkFrontendOrigin(env), ...CLERK]);
  const convex = unique([...convexOrigins(env), ...CONVEX]);
  const directives = {
    "default-src": ["'self'"],
    "script-src": unique([
      "'self'",
      "'unsafe-inline'",
      // Unicorn Studio compiles its scenes to WebAssembly.
      "'wasm-unsafe-eval'",
      dev ? "'unsafe-eval'" : null,
      ...clerk,
      ...UNICORN,
      ...CHATBASE,
    ]),
    "style-src": ["'self'", "'unsafe-inline'", ...TLDRAW],
    "img-src": ["'self'", "data:", "blob:", "https:"],
    "media-src": ["'self'", "blob:", "https:"],
    "font-src": ["'self'", "data:", ...TLDRAW],
    "connect-src": unique([
      "'self'",
      ...convex,
      ...clerk,
      "https://clerk-telemetry.com",
      ...ABLY,
      ...UNICORN,
      "https://storage.googleapis.com",
      ...CHATBASE,
      ...TLDRAW,
      agentsOrigin(env),
      dev ? "ws:" : null,
    ]),
    "frame-src": unique([...clerk, ...CHATBASE]),
    "worker-src": ["'self'", "blob:"],
    "manifest-src": ["'self'"],
    "object-src": ["'none'"],
    "base-uri": ["'self'"],
    "frame-ancestors": ["'none'"],
  };
  const parts = Object.entries(directives).map(
    ([name, values]) => `${name} ${values.join(" ")}`,
  );
  if (!dev) parts.push("upgrade-insecure-requests");
  return parts.join("; ");
}

/** Every header next.config.mjs sets on every path. */
export function securityHeaders(env, { dev = false } = {}) {
  const headers = [
    { key: "Content-Security-Policy", value: contentSecurityPolicy(env, { dev }) },
    { key: "X-Content-Type-Options", value: "nosniff" },
    { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
    // The CSP's frame-ancestors is the standard; this covers older engines.
    { key: "X-Frame-Options", value: "DENY" },
    {
      key: "Permissions-Policy",
      value: "camera=(), geolocation=(), payment=(), usb=()",
    },
  ];
  // HSTS only where it means something: a plain-http localhost must not pin
  // itself to https for a year.
  if (!dev) {
    headers.push({
      key: "Strict-Transport-Security",
      value: "max-age=63072000; includeSubDomains",
    });
  }
  return headers;
}

/**
 * The Convex HTTP-actions origin for a cloud deployment (`<name>.convex.site`
 * beside `<name>.convex.cloud`), or null for anything else.
 */
export function convexSiteOrigin(env) {
  const url = env.CONVEX_SITE_URL || env.NEXT_PUBLIC_CONVEX_SITE_URL;
  if (url) {
    try {
      return new URL(url).origin;
    } catch {
      return null;
    }
  }
  try {
    const parsed = new URL(env.NEXT_PUBLIC_CONVEX_URL ?? "");
    if (!parsed.hostname.endsWith(".convex.cloud")) return null;
    return `https://${parsed.hostname.replace(/\.convex\.cloud$/, ".convex.site")}`;
  } catch {
    return null;
  }
}
