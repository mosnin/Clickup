import { ConvexError } from "convex/values";
import type { MutationCtx, QueryCtx } from "./_generated/server";

// Fixed-window rate limiting, keyed by an opaque string.
//
// Generic because there are already three callers with nothing in common
// except needing a ceiling: unauthenticated device-code creation (keyed by
// IP), authenticated user-code lookup (keyed by Clerk subject), and approval
// attempts. Writing three bespoke counters is how a limit ends up missing
// from the fourth caller.
//
// Fixed windows rather than sliding, deliberately. A sliding window needs one
// row per hit to know what to expire, and a table that grows per request is
// precisely the thing being defended against. The cost is that a caller can
// burst up to 2× the limit across a window boundary; for these callers —
// where the limit exists to make brute force expensive, not to smooth load —
// that factor of two changes nothing.
//
// Same shape as the agentUsage counters in _agentAuth.ts, on purpose.

export type RateLimitRule = {
  /** Distinct budget name, so two callers sharing a subject don't collide. */
  name: string;
  /** Hits permitted per window. */
  limit: number;
  windowMs: number;
};

// The window a timestamp falls in. Integer division, so every caller in the
// same window agrees on its identity without storing a start time.
function windowId(now: number, windowMs: number) {
  return Math.floor(now / windowMs);
}

/**
 * Count one hit against `rule` for `subject`.
 *
 * Returns the number of hits remaining after this one. Throws a ConvexError
 * when the budget is spent — the message is deliberately vague about how
 * close the caller is, since the callers being limited are hostile.
 */
export async function consumeRateLimit(
  ctx: MutationCtx,
  rule: RateLimitRule,
  subject: string,
  message: string,
): Promise<number> {
  const taken = await takeRateLimit(ctx, rule, subject);
  if (!taken.ok) throw new ConvexError(message);
  return taken.remaining;
}

/**
 * Whole seconds until the window `now` falls in ends, at least 1: what a
 * refusal tells the caller to wait (`Retry-After`, ADR 0062). Windows are
 * aligned to the epoch, so anyone holding the rule can compute it.
 */
export function retryAfterSeconds(rule: RateLimitRule, now: number): number {
  const end = (windowId(now, rule.windowMs) + 1) * rule.windowMs;
  return Math.max(1, Math.ceil((end - now) / 1000));
}

/**
 * Whether `subject` has spent `rule` in the current window, without counting
 * anything: the seconds to wait when it has, null when there is room. One
 * indexed read, so a mutation can ask before doing the expensive part.
 */
export async function peekRateLimit(
  ctx: QueryCtx | MutationCtx,
  rule: RateLimitRule,
  subject: string,
): Promise<number | null> {
  const now = Date.now();
  const row = await ctx.db
    .query("rateLimits")
    .withIndex("by_key", (q) => q.eq("key", `${rule.name}:${subject}`))
    .unique();
  if (!row || row.window !== windowId(now, rule.windowMs)) return null;
  return row.count >= rule.limit ? retryAfterSeconds(rule, now) : null;
}

/**
 * Count one hit, or refuse it: the non-throwing form, for a caller that
 * must commit the count and still answer the refusal (a throw would roll
 * the count back with everything else).
 */
export async function takeRateLimit(
  ctx: MutationCtx,
  rule: RateLimitRule,
  subject: string,
): Promise<{ ok: true; remaining: number } | { ok: false; retryAfterSeconds: number }> {
  const now = Date.now();
  const window = windowId(now, rule.windowMs);
  const key = `${rule.name}:${subject}`;

  const existing = await ctx.db
    .query("rateLimits")
    .withIndex("by_key", (q) => q.eq("key", key))
    .unique();

  // A row from an older window is reused rather than deleted: one row per
  // key forever, so the table is bounded by distinct callers rather than by
  // traffic. Retention prunes rows nobody has touched in a while.
  if (!existing) {
    await ctx.db.insert("rateLimits", {
      key,
      window,
      count: 1,
      updatedAt: now,
    });
    return { ok: true, remaining: rule.limit - 1 };
  }

  if (existing.window !== window) {
    await ctx.db.patch(existing._id, { window, count: 1, updatedAt: now });
    return { ok: true, remaining: rule.limit - 1 };
  }

  if (existing.count >= rule.limit) {
    return { ok: false, retryAfterSeconds: retryAfterSeconds(rule, now) };
  }

  await ctx.db.patch(existing._id, {
    count: existing.count + 1,
    updatedAt: now,
  });
  return { ok: true, remaining: rule.limit - existing.count - 1 };
}

/**
 * The subject a failure is counted under, from the address our own route
 * read. Public mutations take that address as an argument, so anyone can
 * claim any address; with DEVICE_PROXY_SECRET set on both sides, only our
 * route's word is taken (`verified`) and everyone else shares one bucket.
 * Without it the address is trusted, so a refusal that would also turn
 * away a valid credential is applied only to a verified subject: otherwise
 * anyone could lock a stranger's address out by claiming it.
 */
export function proxiedSubject(
  clientIp?: string,
  proxySecret?: string,
): { subject: string; verified: boolean } {
  const expected = process.env.DEVICE_PROXY_SECRET;
  if (expected && proxySecret !== expected) {
    return { subject: "unverified", verified: false };
  }
  const ip = (clientIp ?? "").trim().slice(0, 64);
  return { subject: ip ? `ip:${ip}` : "unknown", verified: Boolean(expected) };
}

// ── The rules ──────────────────────────────────────────────────────────

// Unauthenticated. Generous enough that a developer restarting an agent in a
// loop never notices, tight enough that one host cannot fill the table.
export const DEVICE_REQUEST_RULE: RateLimitRule = {
  name: "device_create",
  limit: 30,
  windowMs: 10 * 60 * 1000,
};

// Dynamic client registration is intentionally unauthenticated, but it must
// not be an unbounded database-write endpoint. OpenAI reuses a registered
// client, so this ceiling is far above normal traffic while still containing
// a single source that tries to manufacture clients in a loop.
export const DCR_REGISTRATION_RULE: RateLimitRule = {
  name: "oauth_dcr",
  limit: 60,
  windowMs: 10 * 60 * 1000,
};

// The one that matters.
//
// A person connecting an agent types one code, gets it wrong at most a
// couple of times, and is done. Someone making hundreds of lookups is
// enumerating — and the payoff for a hit is binding somebody else's agent
// runtime to a workspace they control, so the ceiling is low and the window
// is long. Legitimate use never approaches it.
export const CODE_LOOKUP_RULE: RateLimitRule = {
  name: "code_lookup",
  limit: 20,
  windowMs: 10 * 60 * 1000,
};

// Credentials that fail, per address (ADR 0062, "credential_failure"): an
// unknown or revoked bearer on /api/mcp, a refused grant at /oauth/token.
// Every credential Operate issues is 256 random bits, so this is not what
// stops guessing; it bounds the load a flood of made-up credentials puts on
// the key tables and makes the flood visible. A client retrying a stale key
// once a second for a minute still fits.
export const CREDENTIAL_FAILURE_RULE: RateLimitRule = {
  name: "credential_failure",
  limit: 60,
  windowMs: 60 * 1000,
};

/** The stable code of every refusal for rate (ADR 0062). */
export const RATE_LIMITED = "rate_limited";

/**
 * The audit line for a limit that has just been spent (ADR 0062,
 * `ratelimit.tripped`): written by the hit that fills the window, so once
 * per window per subject however long the flood lasts. Names the class and
 * the surface, never the address or the credential.
 */
export function noteTripped(
  taken: { ok: true; remaining: number } | { ok: false; retryAfterSeconds: number },
  rule: RateLimitRule,
  surface: string,
): void {
  if (taken.ok && taken.remaining === 0) {
    console.warn(
      JSON.stringify({ event: "ratelimit.tripped", class: rule.name, surface }),
    );
  }
}
