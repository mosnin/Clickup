// The Admetos session lives entirely in an encrypted, httpOnly cookie. There
// is no server-side session table: the cookie IS the session, and the only
// server-side state is the back-channel deny-list keyed by `sid`
// (convex/users.ts). Edge-safe on purpose — the proxy (src/proxy.ts) opens it — and
// built on WebCrypto alone (AES-256-GCM), so the proxy bundle carries no
// JOSE library.

export const SESSION_COOKIE = "admetos_session";
// The PKCE verifier, state and nonce for one in-flight sign-in. Scoped to the
// auth routes and short-lived; cleared by the callback whatever happens.
export const AUTH_COOKIE = "admetos_auth";

/** Long enough to outlive the refresh token's rotation, short enough to expire. */
export const SESSION_MAX_AGE_S = 60 * 60 * 24 * 30;
export const AUTH_MAX_AGE_S = 60 * 10;

export type AdmetosOrg = {
  id: string;
  slug: string;
  name: string;
  role: "owner" | "admin" | "member";
};

export type AdmetosSession = {
  sub: string;
  sid?: string;
  name?: string;
  givenName?: string;
  email?: string;
  picture?: string;
  org?: AdmetosOrg;
  idToken: string;
  /** Seconds since epoch; the ID token's own `exp`. */
  idTokenExp: number;
  refreshToken?: string;
};

export type PendingAuth = {
  state: string;
  nonce: string;
  verifier: string;
  returnTo: string;
};

// AES-256-GCM wants exactly 32 bytes; hash whatever the operator configured
// so a passphrase of any length is a valid key and never used raw.
async function keyFrom(secret: string): Promise<CryptoKey> {
  if (!secret || secret.length < 32) {
    throw new Error("ADMETOS_SESSION_SECRET must be at least 32 characters");
  }
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(secret),
  );
  return await crypto.subtle.importKey("raw", digest, "AES-GCM", false, [
    "encrypt",
    "decrypt",
  ]);
}

function toB64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromB64url(value: string): Uint8Array<ArrayBuffer> {
  const b64 = value.replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

/** `<iv>.<ciphertext>`: authenticated encryption of the payload and its expiry. */
export async function seal<T>(
  payload: T,
  secret: string,
  maxAgeS: number,
): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const exp = Math.floor(Date.now() / 1000) + maxAgeS;
  const plaintext = new TextEncoder().encode(JSON.stringify({ v: payload, exp }));
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    await keyFrom(secret),
    plaintext,
  );
  return `${toB64url(iv)}.${toB64url(new Uint8Array(ciphertext))}`;
}

/** The payload `seal` wrapped, or null when it is tampered, malformed or expired. */
export async function openSealed<T>(
  value: string | undefined,
  secret: string,
): Promise<T | null> {
  if (!value) return null;
  try {
    const [iv, ciphertext] = value.split(".");
    if (!iv || !ciphertext) return null;
    const plaintext = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: fromB64url(iv) },
      await keyFrom(secret),
      fromB64url(ciphertext),
    );
    const { v, exp } = JSON.parse(new TextDecoder().decode(plaintext)) as {
      v: T;
      exp: number;
    };
    if (typeof exp !== "number" || exp <= Math.floor(Date.now() / 1000)) {
      return null;
    }
    return v ?? null;
  } catch {
    // Tampered, malformed, or sealed under a rotated secret: all mean "no
    // session", never an error page.
    return null;
  }
}

export async function openSession(
  value: string | undefined,
  secret: string | undefined,
): Promise<AdmetosSession | null> {
  if (!secret) return null;
  const session = await openSealed<AdmetosSession>(value, secret);
  return session && typeof session.sub === "string" ? session : null;
}

export async function openPendingAuth(
  value: string | undefined,
  secret: string,
): Promise<PendingAuth | null> {
  const pending = await openSealed<PendingAuth>(value, secret);
  return pending && typeof pending.state === "string" ? pending : null;
}

export function cookieOptions(maxAge: number, path = "/") {
  return {
    httpOnly: true,
    // Browsers accept Secure cookies on http://localhost, so this holds in
    // dev too except in Safari; NODE_ENV=development relaxes it for that.
    secure: process.env.NODE_ENV !== "development",
    sameSite: "lax" as const,
    path,
    maxAge,
  };
}
