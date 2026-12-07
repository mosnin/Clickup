import type { UserIdentity } from "convex/server";
import type { MutationCtx } from "./_generated/server";

// Admetos is an OIDC issuer Convex trusts beside Clerk (auth.config.ts). Its
// ID tokens carry an `org` claim — exactly one organization per token — and
// Operate mirrors that org as a workspace. Admetos owns the org model; this
// file only reads it. Roles map one-to-one and are never widened.

export type AdmetosOrgClaim = {
  id: string;
  slug: string;
  name: string;
  role: "owner" | "admin" | "member";
};

/** True when this identity came from the configured Admetos issuer. */
export function isAdmetosIdentity(identity: UserIdentity): boolean {
  const issuer = process.env.ADMETOS_ISSUER?.replace(/\/+$/, "");
  if (!issuer) return false;
  return identity.issuer.replace(/\/+$/, "") === issuer;
}

export function orgClaim(identity: UserIdentity): AdmetosOrgClaim | null {
  const raw = identity.org;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  if (
    typeof o.id !== "string" ||
    !o.id ||
    typeof o.slug !== "string" ||
    typeof o.name !== "string" ||
    (o.role !== "owner" && o.role !== "admin" && o.role !== "member")
  ) {
    return null;
  }
  return { id: o.id, slug: o.slug, name: o.name, role: o.role };
}

// Placeholder owner for a mirrored workspace whose Admetos owner has not
// signed in to Operate yet. Never a real subject, so `ownerClerkId ===
// identity.subject` checks can't match it.
function unownedMarker(orgId: string) {
  return `admetos-org:${orgId}`;
}

function slugify(input: string): string {
  return (
    input
      .toLowerCase()
      .trim()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "workspace"
  );
}

/**
 * Make sure the workspace mirroring `org` exists and that `subject` holds the
 * membership the token says. Idempotent: called on every ensureCurrent.
 */
export async function syncAdmetosOrg(
  ctx: MutationCtx,
  subject: string,
  org: AdmetosOrgClaim,
) {
  const now = Date.now();
  let workspace = await ctx.db
    .query("workspaces")
    .withIndex("by_admetos_org", (q) => q.eq("admetosOrgId", org.id))
    .first();

  if (!workspace) {
    const base = slugify(org.slug || org.name);
    let slug = base;
    for (let n = 2; ; n += 1) {
      const taken = await ctx.db
        .query("workspaces")
        .withIndex("by_slug", (q) => q.eq("slug", slug))
        .first();
      if (!taken) break;
      slug = `${base}-${n}`;
    }
    const id = await ctx.db.insert("workspaces", {
      name: org.name || org.slug,
      slug,
      ownerClerkId: org.role === "owner" ? subject : unownedMarker(org.id),
      createdAt: now,
      admetosOrgId: org.id,
    });
    workspace = (await ctx.db.get(id))!;
  } else if (
    org.role === "owner" &&
    workspace.ownerClerkId === unownedMarker(org.id)
  ) {
    await ctx.db.patch(workspace._id, { ownerClerkId: subject });
  } else if (org.role !== "owner" && workspace.ownerClerkId === subject) {
    // Demoted in Admetos: the ownership Operate derives from the token goes
    // with it, so owner-only checks stop passing for this subject.
    await ctx.db.patch(workspace._id, { ownerClerkId: unownedMarker(org.id) });
  }

  const membership = await ctx.db
    .query("memberships")
    .withIndex("by_user_and_workspace", (q) =>
      q.eq("userClerkId", subject).eq("workspaceId", workspace._id),
    )
    .first();
  if (!membership) {
    await ctx.db.insert("memberships", {
      workspaceId: workspace._id,
      userClerkId: subject,
      role: org.role,
      joinedAt: now,
    });
  } else if (membership.role !== org.role) {
    await ctx.db.patch(membership._id, { role: org.role });
  }
  return workspace._id;
}

/** Constant-time string comparison; the default runtime has no node:crypto. */
export function secretsMatch(a: string, b: string): boolean {
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  }
  return diff === 0;
}
