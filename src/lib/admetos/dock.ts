// The specialist dock (Admetos ADR 0027): the org's specialists in the Work
// sidebar, read and summoned by the browser straight from the Admetos agent
// layer (`AGENTS_PUBLIC_URL`; contract: agent-starter
// apps/admetos-agents/src/contracts/dock.ts). Operate's part is the sign-in,
// so the browser only ever holds a person token that lives five minutes:
//
//   GET  /api/auth/admetos/dock/login?next=<path>  PKCE S256, state, org_hint, silent first
//   GET  /api/auth/admetos/dock/return             redeem `dock_code` once, at once
//   POST /api/auth/admetos/dock/token              a person token, renewed when due
//
// Operate has no server-side session table, so the dock session handle lives
// where the Admetos session does: sealed into an httpOnly cookie
// (`admetos_dock`), bound to the person and org of that session, never sent to
// script. Signing out revokes it at the agent layer. The protocol is Podium's
// (apps/server/src/admetos/dock.ts) on purpose: one agent layer, one contract.
//
// Off unless AGENTS_PUBLIC_URL is set AND the person signed in with Admetos
// into an org: the routes answer 404 and the sidebar draws nothing.

import { NextResponse } from "next/server";
import { z } from "zod";
import { pkceChallenge } from "@/lib/admetos/oidc";
import {
  cookieOptions,
  seal,
  type AdmetosSession,
} from "@/lib/admetos/session";

/** Operate's app id at the agent layer, the same one its tokens name. */
export const DOCK_APP = "operate";
export const DOCK_COOKIE = "admetos_dock";
export const DOCK_FLOW_COOKIE = "admetos_dock_flow";
/** Covers the dock routes AND the logout route, which revokes the handle. */
export const DOCK_COOKIE_PATH = "/api/auth/admetos";
export const DOCK_FLOW_PATH = "/api/auth/admetos/dock";
export const DOCK_RETURN_PATH = "/api/auth/admetos/dock/return";
export const DOCK_FLOW_MAX_AGE_S = 60 * 10;
/** The handle outlives any one token; the agent layer ends it first if it must. */
export const DOCK_MAX_AGE_S = 60 * 60 * 24 * 7;
/** Renew a person token when less than this is left (the agent layer's rule). */
export const RENEW_BEFORE_MS = 60_000;
const RENEW_ATTEMPTS = 3;
const HTTP_TIMEOUT_MS = 10_000;
/** Silent answers that mean "ask the person": the return route tries once more, out loud. */
const NEEDS_INTERACTION = new Set([
  "login_required",
  "interaction_required",
  "consent_required",
  "account_selection_required",
]);

export type DockFlow = {
  state: string;
  verifier: string;
  /** Who started it, and for which org: the return must be the same. */
  sub: string;
  org: string;
  next: string;
  /** True while this is the `prompt=none` attempt. */
  silent: boolean;
};

/** What the dock cookie holds. Never leaves the server except the token. */
export type DockHold = {
  handle: string;
  accessToken: string;
  /** Milliseconds since epoch. */
  expiresAt: number;
  sub: string;
  org: string;
};

export type DockToken =
  | { signedIn: false; org: string }
  | { signedIn: true; org: string; url: string; accessToken: string; expiresAt: string };

const DockSessionSchema = z.object({
  session: z.string().min(1).max(200),
  accessToken: z.string().min(1).max(8000),
  expiresAt: z.string(),
  org: z.string().min(1).max(128),
  person: z.string().min(1).max(200),
  role: z.enum(["owner", "admin", "member"]),
  app: z.string(),
});
const DockTokenSchema = z.object({
  accessToken: z.string().min(1).max(8000),
  expiresAt: z.string(),
});

/** Reason codes only, never a token, a handle or a code. */
export function logDock(event: string, reason: string) {
  console.warn(`[admetos] dock ${event}: ${reason}`);
}

/**
 * The agent layer's public base URL, or null when the dock is off. https only,
 * except a loopback host, so a token never crosses the network in clear.
 */
export function dockUrl(
  env: Record<string, string | undefined> = process.env,
): string | null {
  const raw = env.AGENTS_PUBLIC_URL?.trim().replace(/\/+$/, "");
  if (!raw) return null;
  try {
    const url = new URL(raw);
    const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
      return null;
    }
    if (url.username || url.password || url.search || url.hash) return null;
    return raw;
  } catch {
    return null;
  }
}

/** The org the dock serves for this session: the one the person signed in to. */
export function sessionOrg(session: AdmetosSession | null): string | null {
  return session?.org?.id ?? null;
}

export function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export function needsInteraction(error: string): boolean {
  return NEEDS_INTERACTION.has(error);
}

/** Where the browser goes to sign in with the agent layer. */
export function signInUrl(
  base: string,
  flow: DockFlow,
  challenge: string,
  returnTo: string,
): URL {
  const url = new URL(`${base}/auth/login`);
  url.searchParams.set("app", DOCK_APP);
  url.searchParams.set("return_to", returnTo);
  url.searchParams.set("state", flow.state);
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("org_hint", flow.org);
  if (flow.silent) url.searchParams.set("prompt", "none");
  return url;
}

/** Redirect to the agent layer's sign-in, with the flow sealed into its cookie. */
export async function startSignIn(
  origin: string,
  base: string,
  secret: string,
  flow: DockFlow,
): Promise<NextResponse> {
  const target = signInUrl(
    base,
    flow,
    await pkceChallenge(flow.verifier),
    `${origin}${DOCK_RETURN_PATH}`,
  );
  const res = NextResponse.redirect(target, 303);
  res.headers.set("cache-control", "no-store");
  res.cookies.set(
    DOCK_FLOW_COOKIE,
    await seal(flow, secret, DOCK_FLOW_MAX_AGE_S),
    cookieOptions(DOCK_FLOW_MAX_AGE_S, DOCK_FLOW_PATH),
  );
  return res;
}

/** Back into the app with `?dock=<outcome>`, the flow cookie gone. */
export function backToApp(
  origin: string,
  next: string,
  outcome: "on" | "failed" | "cancelled",
): NextResponse {
  const url = new URL(next, origin);
  url.searchParams.set("dock", outcome);
  const res = NextResponse.redirect(url, 303);
  res.headers.set("cache-control", "no-store");
  res.cookies.set(DOCK_FLOW_COOKIE, "", cookieOptions(0, DOCK_FLOW_PATH));
  return res;
}

function post(
  base: string,
  path: string,
  body: unknown,
  fetchImpl: typeof fetch,
): Promise<Response> {
  return fetchImpl(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(body),
    redirect: "error",
    cache: "no-store",
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
  });
}

/**
 * Redeem a dock code (single use, 60 seconds) and check what comes back is
 * for this person, this org and Operate. A session for anyone else is revoked
 * at once rather than kept.
 */
export async function redeem(
  base: string,
  code: string,
  flow: DockFlow,
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: true; hold: DockHold } | { ok: false; reason: string }> {
  const res = await post(
    base,
    "/auth/session",
    { code, codeVerifier: flow.verifier },
    fetchImpl,
  ).catch(() => null);
  if (!res) return { ok: false, reason: "unreachable" };
  if (!res.ok) return { ok: false, reason: String(res.status) };
  const parsed = DockSessionSchema.safeParse(await res.json().catch(() => null));
  const expiresAt = parsed.success ? Date.parse(parsed.data.expiresAt) : NaN;
  if (!parsed.success || !Number.isFinite(expiresAt)) {
    return { ok: false, reason: "unreadable" };
  }
  const s = parsed.data;
  const mismatch =
    s.org !== flow.org
      ? "org_mismatch"
      : s.person !== flow.sub
        ? "person_mismatch"
        : s.app !== DOCK_APP
          ? "app_mismatch"
          : null;
  if (mismatch) {
    await revoke(base, s.session, fetchImpl);
    return { ok: false, reason: mismatch };
  }
  return {
    ok: true,
    hold: {
      handle: s.session,
      accessToken: s.accessToken,
      expiresAt,
      sub: flow.sub,
      org: flow.org,
    },
  };
}

export type Renewal =
  | { kind: "ok"; accessToken: string; expiresAt: number }
  /** 401 from the agent layer: the dock session is over, sign in again. */
  | { kind: "ended" }
  /** 503, no answer, or an answer we could not read: keep the session, retry later. */
  | { kind: "unavailable" };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A fresh person token for a held session: up to three tries on 503 or silence. */
export async function renew(
  base: string,
  handle: string,
  fetchImpl: typeof fetch = fetch,
  wait: (ms: number) => Promise<unknown> = sleep,
): Promise<Renewal> {
  for (let attempt = 1; ; attempt += 1) {
    const res = await post(
      base,
      "/auth/session/token",
      { session: handle },
      fetchImpl,
    ).catch(() => null);
    if (res?.status === 401) {
      logDock("session ended", "signin_required");
      return { kind: "ended" };
    }
    if (res?.ok) {
      const parsed = DockTokenSchema.safeParse(await res.json().catch(() => null));
      const expiresAt = parsed.success ? Date.parse(parsed.data.expiresAt) : NaN;
      if (!parsed.success || !Number.isFinite(expiresAt)) {
        logDock("renew refused", "unreadable");
        return { kind: "unavailable" };
      }
      return { kind: "ok", accessToken: parsed.data.accessToken, expiresAt };
    }
    if (res && res.status !== 503) {
      logDock("renew refused", String(res.status));
      return { kind: "unavailable" };
    }
    if (attempt >= RENEW_ATTEMPTS) {
      logDock("renew failed", res ? "503" : "unreachable");
      return { kind: "unavailable" };
    }
    await wait(200 * 3 ** (attempt - 1));
  }
}

/** End a dock session at the agent layer. Never throws: sign-out never waits on it. */
export async function revoke(
  base: string,
  handle: string,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  try {
    const res = await post(base, "/auth/session/revoke", { session: handle }, fetchImpl);
    if (!res.ok) logDock("revoke refused", String(res.status));
  } catch {
    logDock("revoke failed", "unreachable");
  }
}

// One renewal per held session at a time in this process: several tabs asking
// together share one call to the agent layer.
const renewing = new Map<string, Promise<Renewal>>();

export function renewOnce(
  base: string,
  handle: string,
  fetchImpl: typeof fetch = fetch,
): Promise<Renewal> {
  let pending = renewing.get(handle);
  if (!pending) {
    pending = renew(base, handle, fetchImpl).finally(() => renewing.delete(handle));
    renewing.set(handle, pending);
  }
  return pending;
}

/** What the browser is told about a hold that still has time on it. */
export function tokenFor(base: string, hold: DockHold): DockToken {
  return {
    signedIn: true,
    org: hold.org,
    url: base,
    accessToken: hold.accessToken,
    expiresAt: new Date(hold.expiresAt).toISOString(),
  };
}
