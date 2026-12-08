import { ConvexError, v } from "convex/values";
import { mutation, query } from "./_generated/server";
import type { Id } from "./_generated/dataModel";
import {
  ADMETOS_AGENT_SCOPES,
  agentTokenSecret,
  secretsMatch,
} from "./_admetos";
import {
  membershipChangeApplies,
  readMembershipVersion,
} from "./_admetosInbound";
import {
  canAccessSpace,
  getSpaceForList,
  requireListAccess,
  requireMessageParentAccess,
  requireTaskAccess,
} from "./_authz";
import {
  asPerson,
  requirePersonByToken,
  requireTokenWorkspace,
} from "./_admetosPerson";
import { userActor } from "./events";
import { createTaskCore, updateTaskCore } from "./tasks";
import { createMessageCore } from "./messages";

// Admetos PERSON access tokens on Operate's MCP endpoint (the MCP gateway,
// Admetos ADR 0012). A person connects their AI client to their org's gateway
// once; the gateway exchanges that for a 5-minute ES256 `at+jwt` with
// Operate's audience and calls /api/mcp with it. The split is the agent
// token's (admetosAgents.ts):
//
//   1. src/lib/admetos/person-token.ts (Next) verifies signature, iss, aud,
//      typ, lifetime and the person shape.
//   2. It calls registerPersonToken here with ADMETOS_AGENT_TOKEN_SECRET and
//      the verified claims: `sub` is the person (users.clerkId holds the
//      Admetos subject for people who sign in with Admetos), `org` the
//      workspace mirroring it.
//   3. The token's SHA-256 is stored, and the person tools below accept the
//      token and run as that person: same _authz, same actor cores, same
//      events as the app. No agent row, no second permission model.
//
// Registration never creates anything: a person who has never signed in to
// Operate, or is not a member of the mirrored workspace, is refused. The
// token's org role is not trusted to widen what Operate already knows.

const TOKEN_HASH = /^[0-9a-f]{64}$/;
const MAX_TOKEN_LIFETIME_MS = 5 * 60 * 1000 + 30_000;
const SWEEP = 8;

function refuse(code: string, message: string): never {
  throw new ConvexError({ code, message });
}

export const registerPersonToken = mutation({
  args: {
    secret: v.string(),
    tokenHash: v.string(),
    expiresAt: v.number(),
    orgId: v.string(),
    subject: v.string(),
    scopes: v.array(v.string()),
    // Accounts' membership version on the token's org claim, when stamped.
    membershipVersion: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const expected = agentTokenSecret();
    if (!expected || !secretsMatch(args.secret, expected)) {
      refuse("forbidden", "Not authorized");
    }
    const now = Date.now();
    if (
      !TOKEN_HASH.test(args.tokenHash) ||
      !args.orgId ||
      !args.subject ||
      args.subject.startsWith("agent:") ||
      args.expiresAt <= now ||
      args.expiresAt > now + MAX_TOKEN_LIFETIME_MS
    ) {
      refuse("invalid_request", "Malformed person token registration");
    }
    const scopes = args.scopes.filter((s) =>
      (ADMETOS_AGENT_SCOPES as readonly string[]).includes(s),
    );
    if (scopes.length === 0) {
      refuse("insufficient_scope", "The token grants no Operate scope");
    }
    const workspace = await ctx.db
      .query("workspaces")
      .withIndex("by_admetos_org", (q) => q.eq("admetosOrgId", args.orgId))
      .first();
    if (!workspace) {
      refuse(
        "org_not_linked",
        "This organization has no Operate workspace. Someone in it signs in to Operate with Admetos first.",
      );
    }
    if (workspace.suspendedAt !== undefined) {
      refuse("workspace_suspended", "This workspace is suspended");
    }
    const user = await ctx.db
      .query("users")
      .withIndex("by_clerk_id", (q) => q.eq("clerkId", args.subject))
      .first();
    if (!user) {
      refuse(
        "unknown_person",
        "Sign in to Operate with Admetos once, then connect again.",
      );
    }
    if (user.suspendedAt) refuse("account_suspended", "Account suspended");
    if (user.erasedAt) refuse("account_deleted", "This account was deleted");
    const membership = await ctx.db
      .query("memberships")
      .withIndex("by_user_and_workspace", (q) =>
        q.eq("userClerkId", args.subject).eq("workspaceId", workspace._id),
      )
      .unique();
    if (!membership) {
      refuse("not_a_member", "You are not a member of this workspace in Operate.");
    }
    // A token minted before a membership change Operate already applied
    // (a removal followed by a re-add, a demotion) speaks for a membership
    // that no longer exists. Read-only: a token never moves the mark.
    const mark = await ctx.db
      .query("admetosMembershipMarks")
      .withIndex("by_org_user", (q) =>
        q.eq("admetosOrgId", args.orgId).eq("userClerkId", args.subject),
      )
      .first();
    if (!membershipChangeApplies(mark?.version, readMembershipVersion(args.membershipVersion))) {
      refuse(
        "stale_membership",
        "Your access in this workspace changed since this token was issued. Connect again.",
      );
    }

    const existing = await ctx.db
      .query("admetosPersonTokens")
      .withIndex("by_token_hash", (q) => q.eq("tokenHash", args.tokenHash))
      .unique();
    if (existing) {
      if (
        existing.userClerkId !== args.subject ||
        existing.workspaceId !== workspace._id
      ) {
        refuse("invalid_request", "Token already registered to someone else");
      }
    } else {
      await ctx.db.insert("admetosPersonTokens", {
        tokenHash: args.tokenHash,
        userClerkId: args.subject,
        workspaceId: workspace._id,
        scopes,
        expiresAt: args.expiresAt,
        createdAt: now,
      });
    }
    const stale = await ctx.db
      .query("admetosPersonTokens")
      .withIndex("by_expires", (q) => q.lt("expiresAt", now))
      .take(SWEEP);
    for (const row of stale) await ctx.db.delete(row._id);
    return { workspaceId: workspace._id };
  },
});

// ── The person's tools ───────────────────────────────────────────────────
//
// Small on purpose: the work a person asks their assistant for (what is on
// my plate, add this, move that, say this on it). Each one resolves the
// person, signs the ctx in as them, and goes through the app's own checks.

export const whoami = query({
  args: { token: v.string() },
  handler: async (ctx, { token }) => {
    const person = await requirePersonByToken(ctx, token);
    const [user, workspace, membership] = await Promise.all([
      ctx.db
        .query("users")
        .withIndex("by_clerk_id", (q) => q.eq("clerkId", person.subject))
        .first(),
      ctx.db.get(person.workspaceId),
      ctx.db
        .query("memberships")
        .withIndex("by_user_and_workspace", (q) =>
          q.eq("userClerkId", person.subject).eq("workspaceId", person.workspaceId),
        )
        .unique(),
    ]);
    return {
      kind: "person" as const,
      userId: person.subject,
      name: user?.name ?? user?.email ?? "Someone",
      email: user?.email ?? null,
      workspace: { id: person.workspaceId, name: workspace?.name ?? "" },
      role: membership?.role ?? "member",
      canWrite: person.canWrite,
    };
  },
});

/** Spaces, projects and lists in the workspace that this person can open. */
export const tree = query({
  args: { token: v.string() },
  handler: async (ctx, { token }) => {
    const person = await requirePersonByToken(ctx, token);
    const identity = { subject: person.subject };
    const spaces = await ctx.db
      .query("spaces")
      .withIndex("by_parent", (q) =>
        q.eq("parentType", "workspace").eq("parentId", person.workspaceId),
      )
      .collect();
    const out = [];
    for (const space of spaces) {
      if (space.archivedAt !== undefined) continue;
      if (!(await canAccessSpace(ctx, space, identity))) continue;
      const projects = (
        await ctx.db
          .query("projects")
          .withIndex("by_space", (q) => q.eq("spaceId", space._id))
          .collect()
      ).filter((p) => p.archivedAt === undefined);
      const listsUnder = async (parentType: "space" | "project", parentId: string) =>
        (
          await ctx.db
            .query("lists")
            .withIndex("by_parent", (q) =>
              q.eq("parentType", parentType).eq("parentId", parentId),
            )
            .collect()
        ).map((l) => ({ id: l._id, name: l.name }));
      out.push({
        id: space._id,
        name: space.name,
        lists: await listsUnder("space", space._id),
        projects: await Promise.all(
          projects.map(async (p) => ({
            id: p._id,
            name: p.name,
            lists: await listsUnder("project", p._id),
          })),
        ),
      });
    }
    return out;
  },
});

export const listTasks = query({
  args: { token: v.string(), listId: v.id("lists") },
  handler: async (ctx, { token, listId }) => {
    const person = await requirePersonByToken(ctx, token);
    const { space } = await requireListAccess(asPerson(ctx, person), listId);
    requireTokenWorkspace(space, person);
    const [tasks, statuses] = await Promise.all([
      ctx.db
        .query("tasks")
        .withIndex("by_list", (q) => q.eq("listId", listId))
        .collect(),
      ctx.db
        .query("listStatuses")
        .withIndex("by_list", (q) => q.eq("listId", listId))
        .collect(),
    ]);
    const statusById = new Map(statuses.map((s) => [s._id as string, s]));
    return tasks.map((task) => {
      const status = task.statusId ? statusById.get(task.statusId) : undefined;
      return {
        id: task._id,
        title: task.title,
        status: status?.name ?? null,
        statusCategory: status?.category ?? null,
        priority: task.priority ?? null,
        dueDate: task.dueDate ?? null,
        assigneeIds: task.assigneeClerkIds ?? [],
      };
    });
  },
});

export const getTask = query({
  args: { token: v.string(), taskId: v.id("tasks") },
  handler: async (ctx, { token, taskId }) => {
    const person = await requirePersonByToken(ctx, token);
    const { task, list } = await requireTaskAccess(asPerson(ctx, person), taskId);
    const space = await getSpaceForList(ctx, list);
    if (!space) throw new ConvexError("Orphan list");
    requireTokenWorkspace(space, person);
    const statuses = await ctx.db
      .query("listStatuses")
      .withIndex("by_list", (q) => q.eq("listId", list._id))
      .collect();
    return {
      id: task._id,
      listId: list._id,
      listName: list.name,
      title: task.title,
      description: task.description ?? "",
      statusId: task.statusId ?? null,
      priority: task.priority ?? null,
      dueDate: task.dueDate ?? null,
      assigneeIds: task.assigneeClerkIds ?? [],
      statuses: statuses.map((s) => ({
        id: s._id,
        name: s.name,
        category: s.category,
      })),
    };
  },
});

const priority = v.union(
  v.literal("urgent"),
  v.literal("high"),
  v.literal("normal"),
  v.literal("low"),
);

export const createTask = mutation({
  args: {
    token: v.string(),
    listId: v.id("lists"),
    title: v.string(),
    description: v.optional(v.string()),
    priority: v.optional(priority),
    dueDate: v.optional(v.number()),
  },
  handler: async (ctx, { token, ...args }): Promise<Id<"tasks">> => {
    const person = await requirePersonByToken(ctx, token, "write");
    const pctx = asPerson(ctx, person);
    const { space, identity } = await requireListAccess(pctx, args.listId);
    requireTokenWorkspace(space, person);
    const actor = await userActor(pctx, identity.subject);
    return await createTaskCore(pctx, args, actor);
  },
});

export const updateTask = mutation({
  args: {
    token: v.string(),
    taskId: v.id("tasks"),
    title: v.optional(v.string()),
    description: v.optional(v.string()),
    statusId: v.optional(v.id("listStatuses")),
    priority: v.optional(v.union(priority, v.null())),
    dueDate: v.optional(v.union(v.number(), v.null())),
  },
  handler: async (ctx, { token, ...args }) => {
    const person = await requirePersonByToken(ctx, token, "write");
    const pctx = asPerson(ctx, person);
    const { list, identity } = await requireTaskAccess(pctx, args.taskId);
    const space = await getSpaceForList(pctx, list);
    if (!space) throw new ConvexError("Orphan list");
    requireTokenWorkspace(space, person);
    const actor = await userActor(pctx, identity.subject);
    await updateTaskCore(pctx, args, actor);
    return { ok: true as const };
  },
});

export const commentOnTask = mutation({
  args: { token: v.string(), taskId: v.id("tasks"), body: v.string() },
  handler: async (ctx, { token, taskId, body }) => {
    const person = await requirePersonByToken(ctx, token, "write");
    const pctx = asPerson(ctx, person);
    const { list } = await requireTaskAccess(pctx, taskId);
    const space = await getSpaceForList(pctx, list);
    if (!space) throw new ConvexError("Orphan list");
    requireTokenWorkspace(space, person);
    const { identity, workspaceId } = await requireMessageParentAccess(
      pctx,
      "task",
      taskId,
    );
    const actor = await userActor(pctx, identity.subject);
    return await createMessageCore(
      pctx,
      { parentType: "task", parentId: taskId, body },
      actor,
      workspaceId,
    );
  },
});
