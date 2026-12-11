import { ConvexError, v } from "convex/values";
import { internalMutation, mutation, query } from "./_generated/server";
import type { MutationCtx, QueryCtx } from "./_generated/server";
import { hasNamedPersonalSpace } from "./_userSpaces";
import {
  isAdmetosIdentity,
  orgClaim,
  secretsMatch,
  syncAdmetosOrg,
} from "./_admetos";
import { RETIRED_SIGNING_KEYS_SETTING } from "./_admetosInbound";

// Convex indexes are not unique constraints. The Clerk webhook and
// users.ensureCurrent can both insert a users row (and a Personal space)
// on first login; .unique() then throws on every later visit. Home's
// useQuery rethrows that during render. Prefer .first() for clerkId
// lookups — one of the rows is enough to proceed.
async function userByClerkId(ctx: QueryCtx | MutationCtx, clerkId: string) {
  return await ctx.db
    .query("users")
    .withIndex("by_clerk_id", (q) => q.eq("clerkId", clerkId))
    .first();
}

// Called by the Clerk webhook (user.created / user.updated).
export const upsertFromClerk = internalMutation({
  args: {
    clerkId: v.string(),
    email: v.string(),
    emailVerified: v.boolean(),
    name: v.optional(v.string()),
    imageUrl: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    // Store emails lowercased so the by_email index is a reliable lookup key
    // (admin grants, mention resolution). Emails are case-insensitive in
    // practice, and the env-allowlist admin check already lowercases.
    const email = args.email.toLowerCase();
    const existing = await userByClerkId(ctx, args.clerkId);

    if (existing?.erasedAt) return existing._id;
    if (existing) {
      await ctx.db.patch(existing._id, {
        email,
        emailVerified: args.emailVerified,
        name: args.name,
        imageUrl: args.imageUrl,
      });
      return existing._id;
    }

    const userId = await ctx.db.insert("users", {
      clerkId: args.clerkId,
      email,
      emailVerified: args.emailVerified,
      name: args.name,
      imageUrl: args.imageUrl,
    });

    // Seed the default Personal space only. Extra user-scoped spaces
    // (company spaces created via spaces.create) must stay; .unique()
    // on this index is what crashed Home.
    if (!(await hasNamedPersonalSpace(ctx, args.clerkId))) {
      await ctx.db.insert("spaces", {
        name: "Personal",
        color: "#6366f1",
        parentType: "user",
        parentId: args.clerkId,
        position: 0,
        createdAt: Date.now(),
      });
    }

    return userId;
  },
});

export const deleteFromClerk = internalMutation({
  args: { clerkId: v.string() },
  handler: async (ctx, { clerkId }) => {
    const rows = await ctx.db
      .query("users")
      .withIndex("by_clerk_id", (q) => q.eq("clerkId", clerkId))
      .collect();
    for (const user of rows) await ctx.db.delete(user._id);
  },
});

// Idempotent client-callable bootstrap. The Clerk webhook is the canonical
// source of user records, but this mutation lets the dashboard self-heal
// when a user lands before the webhook has fired (e.g. local dev without
// public webhook delivery).
export const ensureCurrent = mutation({
  args: {},
  handler: async (ctx) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new ConvexError("Not authenticated");

    const existing = await userByClerkId(ctx, identity.subject);
    // An erased account is never filled in again: a token that outlived the
    // deletion must not bring the name back.
    if (existing?.erasedAt) throw new ConvexError("This account was deleted");
    // Admetos has no user webhook: its signed ID token is the profile, so
    // this mutation plays the webhook's part and keeps the row current.
    const admetos = isAdmetosIdentity(identity);

    if (!existing) {
      await ctx.db.insert("users", {
        clerkId: identity.subject,
        email: (identity.email ?? "").toLowerCase(),
        // The self-healing path cannot independently prove the email. The
        // signed Clerk webhook upgrades this once the primary address is
        // verified, so UserInfo never asserts a fact we did not receive. An
        // Admetos ID token's email_verified IS a signed assertion.
        emailVerified: admetos && identity.emailVerified === true,
        name: identity.name,
        imageUrl: identity.pictureUrl,
      });
    } else if (admetos) {
      await ctx.db.patch(existing._id, {
        ...(identity.email ? { email: identity.email.toLowerCase() } : {}),
        emailVerified: identity.emailVerified === true,
        name: identity.name ?? existing.name,
        imageUrl: identity.pictureUrl ?? existing.imageUrl,
      });
    }

    if (!(await hasNamedPersonalSpace(ctx, identity.subject))) {
      await ctx.db.insert("spaces", {
        name: "Personal",
        color: "#6366f1",
        parentType: "user",
        parentId: identity.subject,
        position: 0,
        createdAt: Date.now(),
      });
    }

    if (admetos) {
      const org = orgClaim(identity);
      if (org) await syncAdmetosOrg(ctx, identity.subject, org);
    }
  },
});

// OIDC back-channel logout. The Next route verifies the issuer's signed
// logout token, then records the sid here; the token route refuses to hand
// out ID tokens for a revoked sid. The shared secret is what stops anyone
// else from signing people out by sid.
export const revokeAdmetosSession = mutation({
  args: { secret: v.string(), sid: v.string(), sub: v.optional(v.string()) },
  handler: async (ctx, { secret, sid, sub }) => {
    const expected = process.env.ADMETOS_BACKCHANNEL_SECRET;
    if (!expected || !secretsMatch(secret, expected)) {
      throw new ConvexError("Not authorized");
    }
    const existing = await ctx.db
      .query("admetosRevokedSessions")
      .withIndex("by_sid", (q) => q.eq("sid", sid))
      .first();
    if (!existing) {
      await ctx.db.insert("admetosRevokedSessions", {
        sid,
        sub,
        revokedAt: Date.now(),
      });
    }
  },
});

// A sid is an opaque random handle, so answering "is this one revoked"
// reveals nothing about anybody. With `sub`, a person whose account was
// erased (ADR 0020) is answered as revoked too: their session ends at its
// next token request, wherever it was opened. Subjects are opaque ids, and
// the answer is a yes or a no.
export const isAdmetosSessionRevoked = query({
  args: { sid: v.optional(v.string()), sub: v.optional(v.string()) },
  handler: async (ctx, { sid, sub }) => {
    if (sid) {
      const row = await ctx.db
        .query("admetosRevokedSessions")
        .withIndex("by_sid", (q) => q.eq("sid", sid))
        .first();
      if (row) return true;
    }
    if (!sub) return false;
    const user = await userByClerkId(ctx, sub);
    return user?.erasedAt !== undefined;
  },
});

// Signing keys Admetos retired at once (signing_key.retired, recorded by
// admetosInbound.ts). A kid is the issuer's public key id; whether it was
// retired is no secret.
export const isAdmetosSigningKeyRetired = query({
  args: { kid: v.string() },
  handler: async (ctx, { kid }) => {
    const row = await ctx.db
      .query("platformSettings")
      .withIndex("by_key", (q) => q.eq("key", RETIRED_SIGNING_KEYS_SETTING))
      .first();
    return Array.isArray(row?.value) && row.value.includes(kid);
  },
});

export const current = query({
  args: {},
  handler: async (ctx) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) return null;
    return await userByClerkId(ctx, identity.subject);
  },
});

export const listByClerkIds = query({
  args: { clerkIds: v.array(v.string()) },
  handler: async (ctx, { clerkIds }) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) return [];
    const myMemberships = await ctx.db
      .query("memberships")
      .withIndex("by_user", (q) => q.eq("userClerkId", identity.subject))
      .collect();
    const myWorkspaces = new Set(
      myMemberships.map((m) => m.workspaceId as string),
    );
    const results = [];
    for (const id of clerkIds) {
      if (id !== identity.subject) {
        const theirMemberships = await ctx.db
          .query("memberships")
          .withIndex("by_user", (q) => q.eq("userClerkId", id))
          .collect();
        const shared = theirMemberships.some((m) =>
          myWorkspaces.has(m.workspaceId as string),
        );
        if (!shared) continue;
      }
      const user = await userByClerkId(ctx, id);
      if (user) results.push(user);
    }
    return results;
  },
});
