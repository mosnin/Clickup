import type { MutationCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import {
  FORMER_MEMBER,
  eraseLeadingName,
  eraseMentionNames,
  eraseMentionTokens,
} from "./_admetosInbound";
import { indexableText, shouldIndexMessage } from "./_indexable";
import { roomKey } from "../src/lib/buzz/bridge";

type Scope = { scopeType: "user" | "workspace"; scopeId: string };

/**
 * Erase Operate's copy of a person whose Admetos account is gone (ADR 0020).
 * Idempotent: every step is a delete or an overwrite with the same value.
 *
 * The profile row is one per person, not per workspace, and the account it
 * mirrors no longer exists, so it keeps only its id (records still point at
 * it) and every reader shows "Former member". What only that person used
 * (appearance, layouts, favourites, notifications, their mention inbox,
 * presence, read markers, and every OAuth grant they approved, wherever its
 * agent lives) is deleted. Work in this workspace, and in their personal
 * space, stays; the names copied onto it are replaced. Another workspace's
 * copies wait for that workspace's own event.
 *
 * Most copies carry the person's id next to their name and are renamed by
 * id: authorship columns, and every `@[Name](id)` mention token in a body,
 * which becomes `@[Former member](id)`. Bodies that mention them are found
 * through their mention rows (read before those rows are deleted, so this
 * reaches every workspace's at the first event), and the in-scope bodies no
 * mention row points at (task descriptions, revisions, plan nodes, pages)
 * by walking the scope. A body that changed loses its embedding, whose
 * preview held the old text, and is indexed again.
 *
 * A few copies carry only the name (a channel's last-message line, who
 * retracted a plan node, who wrote a page or chat mention, the preview of
 * one, a teammate's notification); those are renamed by the names this
 * workspace's id-linked copies held, collected before they were replaced, so
 * the second workspace's event still finds them after the profile row lost
 * the name.
 *
 * The profile's email is only on the row until the first event, so that
 * event clears it from every invitation sent to it: pending ones are revoked
 * as well, so nothing links the erased person to whoever holds that address
 * next. Invitations they accepted are cleared per workspace.
 */
export async function erasePerson(
  ctx: MutationCtx,
  workspaceId: Id<"workspaces">,
  userId: string,
  person: Doc<"users"> | null,
): Promise<void> {
  const oldNames = new Set<string>();
  const remember = (name: string | undefined) => {
    if (name && name !== FORMER_MEMBER) oldNames.add(name);
  };
  const scrub = (text: string) => {
    const out = eraseMentionTokens(text, userId);
    out.names.forEach(remember);
    return out.text;
  };

  if (person && !person.erasedAt) {
    remember(person.name);
    if (person.email) await eraseInvitesTo(ctx, person.email.toLowerCase(), userId);
    await ctx.db.patch(person._id, {
      name: FORMER_MEMBER,
      email: "",
      emailVerified: undefined,
      imageUrl: undefined,
      suspendedReason: undefined,
      erasedAt: Date.now(),
    });
  }
  for (const invite of await ctx.db
    .query("invites")
    .withIndex("by_workspace", (q) => q.eq("workspaceId", workspaceId))
    .collect()) {
    if (invite.acceptedByClerkId === userId && invite.email !== "") {
      await ctx.db.patch(invite._id, { email: "" });
    }
  }

  // Bodies that mention them, wherever they are: their mention rows say
  // where. Read now, deleted with the rest of what was theirs below.
  const theirMentions = await ctx.db
    .query("mentions")
    .withIndex("by_user", (q) => q.eq("mentionedClerkId", userId))
    .collect();
  const mentionedPages = new Set<string>();
  for (const m of theirMentions) {
    if (m.messageId) {
      const msg = await ctx.db.get(m.messageId);
      if (!msg) continue;
      const body = scrub(msg.body);
      if (body === msg.body) continue;
      await ctx.db.patch(msg._id, { body });
      const scope = await forgetEmbedding(ctx, "message", msg._id);
      if (scope && shouldIndexMessage(body)) {
        await ctx.scheduler.runAfter(0, internal.ai.indexMessage, {
          messageId: msg._id,
          text: indexableText(body),
          ...scope,
        });
      }
    } else if (m.parentType === "page") {
      mentionedPages.add(m.parentId);
    }
  }

  const own = [
    ctx.db.query("uiPreferences").withIndex("by_user", (q) => q.eq("userClerkId", userId)).collect(),
    ctx.db.query("screenLayouts").withIndex("by_user", (q) => q.eq("userClerkId", userId)).collect(),
    ctx.db.query("favorites").withIndex("by_user", (q) => q.eq("userClerkId", userId)).collect(),
    ctx.db.query("notifications").withIndex("by_user", (q) => q.eq("userClerkId", userId)).collect(),
    ctx.db.query("presence").withIndex("by_actor", (q) => q.eq("actorId", userId)).collect(),
    ctx.db.query("channelReads").withIndex("by_actor", (q) => q.eq("actorId", userId)).collect(),
    // A grant with no account behind it: a personal agent's token would
    // otherwise keep working, since it is checked against the id alone.
    ctx.db.query("oauthAuthorizationCodes").withIndex("by_user", (q) => q.eq("userClerkId", userId)).collect(),
    ctx.db.query("oauthAccessTokens").withIndex("by_user", (q) => q.eq("userClerkId", userId)).collect(),
  ];
  for (const row of theirMentions) await ctx.db.delete(row._id);
  for (const rows of await Promise.all(own)) {
    for (const row of rows) await ctx.db.delete(row._id);
  }

  // Names copied onto this workspace's records, and onto their personal
  // space's, which no workspace event would otherwise reach.
  const scopes: Scope[] = [
    { scopeType: "workspace", scopeId: String(workspaceId) },
    { scopeType: "user", scopeId: userId },
  ];
  const inScope = (e: { scopeType: string; scopeId: string }) =>
    scopes.some((s) => s.scopeType === e.scopeType && s.scopeId === e.scopeId);

  const authored = await ctx.db
    .query("events")
    .withIndex("by_actor", (q) => q.eq("actorType", "user").eq("actorId", userId))
    .collect();
  for (const e of authored) {
    if (inScope(e) && e.actorName !== FORMER_MEMBER) {
      remember(e.actorName);
      await ctx.db.patch(e._id, { actorName: FORMER_MEMBER });
    }
  }
  const aboutThem = await ctx.db
    .query("events")
    .withIndex("by_actor", (q) => q.eq("actorType", "system").eq("actorId", "admetos"))
    .collect();
  for (const e of aboutThem) {
    if (inScope(e) && e.entityId === userId && e.entityTitle !== FORMER_MEMBER) {
      await ctx.db.patch(e._id, { entityTitle: FORMER_MEMBER });
    }
  }

  const pages: Doc<"pages">[] = [];
  const nodes: Doc<"planNodes">[] = [];
  for (const s of scopes) {
    pages.push(
      ...(await ctx.db
        .query("pages")
        .withIndex("by_scope", (q) => q.eq("scopeType", s.scopeType).eq("scopeId", s.scopeId))
        .collect()),
    );
    nodes.push(
      ...(await ctx.db
        .query("planNodes")
        .withIndex("by_scope_and_kind", (q) =>
          q.eq("scopeType", s.scopeType).eq("scopeId", s.scopeId),
        )
        .collect()),
    );
  }
  // A page that mentions them in another workspace is rewritten by id now:
  // its mention row is gone once this event is applied.
  const scoped = new Set(pages.map((p) => String(p._id)));
  for (const id of mentionedPages) {
    if (scoped.has(id)) continue;
    const page = await ctx.db.get(id as Id<"pages">);
    if (page) pages.push(page);
  }
  for (const page of pages) {
    const patch: Partial<Doc<"pages">> = {};
    if (page.createdByActorId === userId && page.createdByName !== FORMER_MEMBER) {
      remember(page.createdByName);
      patch.createdByName = FORMER_MEMBER;
    }
    if (page.updatedByActorId === userId && page.updatedByName !== FORMER_MEMBER) {
      remember(page.updatedByName);
      patch.updatedByName = FORMER_MEMBER;
    }
    const markdown = scrub(page.markdown);
    if (markdown !== page.markdown) patch.markdown = markdown;
    if (Object.keys(patch).length) await ctx.db.patch(page._id, patch);
    if (patch.markdown !== undefined) {
      const scope = await forgetEmbedding(ctx, "page", page._id);
      if (scope) {
        await ctx.scheduler.runAfter(0, internal.ai.indexPage, {
          pageId: page._id,
          title: page.title,
          text: markdown,
          ...scope,
        });
      }
    }
    const revisions = await ctx.db
      .query("pageRevisions")
      .withIndex("by_page", (q) => q.eq("pageId", page._id))
      .collect();
    for (const r of revisions) {
      const rev: Partial<Doc<"pageRevisions">> = {};
      if (r.actorId === userId && r.actorName !== FORMER_MEMBER) {
        remember(r.actorName);
        rev.actorName = FORMER_MEMBER;
      }
      const old = scrub(r.markdown);
      if (old !== r.markdown) rev.markdown = old;
      if (Object.keys(rev).length) await ctx.db.patch(r._id, rev);
    }
  }
  for (const n of nodes) {
    const patch: Partial<Doc<"planNodes">> = {};
    if (n.authorId === userId && n.authorName !== FORMER_MEMBER) {
      remember(n.authorName);
      patch.authorName = FORMER_MEMBER;
    }
    if (n.acceptedByClerkId === userId && n.acceptedByName !== FORMER_MEMBER) {
      remember(n.acceptedByName);
      patch.acceptedByName = FORMER_MEMBER;
    }
    const body = scrub(n.body);
    if (body !== n.body) patch.body = body;
    if (Object.keys(patch).length) await ctx.db.patch(n._id, patch);
  }

  // Tasks and the revisions asked of them, or of their lists.
  for (const s of scopes) {
    for (const list of await listsIn(ctx, s)) {
      await eraseInRevisions(ctx, "list", list._id, userId, scrub, remember);
      const tasks = await ctx.db
        .query("tasks")
        .withIndex("by_list", (q) => q.eq("listId", list._id))
        .collect();
      for (const task of tasks) {
        await eraseInRevisions(ctx, "task", task._id, userId, scrub, remember);
        if (!task.description) continue;
        const description = scrub(task.description);
        if (description === task.description) continue;
        await ctx.db.patch(task._id, { description });
        if (await forgetEmbedding(ctx, "task", task._id)) {
          await ctx.scheduler.runAfter(0, internal.ai.indexTask, { taskId: task._id });
        }
      }
    }
  }

  // The copies that carry only a name.
  if (oldNames.size === 0) return;
  for (const n of nodes) {
    if (n.retractedByName && oldNames.has(n.retractedByName)) {
      await ctx.db.patch(n._id, { retractedByName: FORMER_MEMBER });
    }
  }
  const mentionParents: { parentType: "page" | "room"; parentId: string }[] =
    pages.map((p) => ({ parentType: "page" as const, parentId: p._id }));
  for (const s of scopes) {
    const channels = await ctx.db
      .query("channels")
      .withIndex("by_scope", (q) => q.eq("scopeType", s.scopeType).eq("scopeId", s.scopeId))
      .collect();
    for (const c of channels) {
      if (c.lastMessageByName && oldNames.has(c.lastMessageByName)) {
        await ctx.db.patch(c._id, { lastMessageByName: FORMER_MEMBER });
      }
    }
    const rooms = await ctx.db
      .query("buzzChannels")
      .withIndex("by_scope_channel", (q) =>
        q.eq("scopeType", s.scopeType).eq("scopeId", s.scopeId),
      )
      .collect();
    for (const room of rooms) {
      mentionParents.push({ parentType: "room", parentId: roomKey(s, room.channelId) });
    }
  }
  // Page and chat mentions of other people say who wrote them by name, and
  // quote the sentence, which may name them too.
  for (const parent of mentionParents) {
    const mentions = await ctx.db
      .query("mentions")
      .withIndex("by_parent", (q) =>
        q.eq("parentType", parent.parentType).eq("parentId", parent.parentId),
      )
      .collect();
    for (const m of mentions) {
      const patch: Partial<Doc<"mentions">> = {};
      if (m.byName && oldNames.has(m.byName)) patch.byName = FORMER_MEMBER;
      if (m.snippet) {
        const snippet = eraseMentionNames(scrub(m.snippet), oldNames);
        if (snippet !== m.snippet) patch.snippet = snippet;
      }
      if (Object.keys(patch).length) await ctx.db.patch(m._id, patch);
    }
  }
  // A teammate's notification: "Ada mentioned you", quoting the message.
  const members = await ctx.db
    .query("memberships")
    .withIndex("by_workspace", (q) => q.eq("workspaceId", workspaceId))
    .collect();
  for (const member of members) {
    const notes = await ctx.db
      .query("notifications")
      .withIndex("by_user", (q) => q.eq("userClerkId", member.userClerkId))
      .collect();
    for (const n of notes) {
      const title = eraseLeadingName(n.title, oldNames);
      const body = n.body === undefined ? undefined : eraseMentionNames(n.body, oldNames);
      if (title !== n.title || body !== n.body) {
        await ctx.db.patch(n._id, { title, body });
      }
    }
  }
}

/** Every invitation sent to an erased person's address loses it. */
async function eraseInvitesTo(ctx: MutationCtx, email: string, userId: string) {
  const invites = await ctx.db
    .query("invites")
    .withIndex("by_email", (q) => q.eq("email", email))
    .collect();
  for (const invite of invites) {
    if (invite.acceptedAt !== undefined && invite.acceptedByClerkId !== userId) continue;
    await ctx.db.patch(invite._id, {
      email: "",
      ...(invite.acceptedAt === undefined && invite.revokedAt === undefined
        ? { revokedAt: Date.now() }
        : {}),
    });
  }
}

async function eraseInRevisions(
  ctx: MutationCtx,
  parentType: "task" | "list",
  parentId: string,
  userId: string,
  scrub: (text: string) => string,
  remember: (name: string | undefined) => void,
) {
  const revisions = await ctx.db
    .query("revisions")
    .withIndex("by_parent", (q) => q.eq("parentType", parentType).eq("parentId", parentId))
    .collect();
  for (const r of revisions) {
    const patch: Partial<Doc<"revisions">> = {};
    if (r.requestedByActorId === userId && r.requestedByName !== FORMER_MEMBER) {
      remember(r.requestedByName);
      patch.requestedByName = FORMER_MEMBER;
    }
    if (r.addressedByActorId === userId && r.addressedByName !== FORMER_MEMBER) {
      remember(r.addressedByName);
      patch.addressedByName = FORMER_MEMBER;
    }
    const body = scrub(r.body);
    if (body !== r.body) patch.body = body;
    if (r.responseNote) {
      const note = scrub(r.responseNote);
      if (note !== r.responseNote) patch.responseNote = note;
    }
    if (Object.keys(patch).length) await ctx.db.patch(r._id, patch);
  }
}

/**
 * Every list in a scope, archived spaces included (_scope.ts walks only the
 * live ones, which is right for reading and wrong for erasing).
 */
async function listsIn(ctx: MutationCtx, s: Scope): Promise<Doc<"lists">[]> {
  const byParent = (parentType: "space" | "folder" | "project", parentId: string) =>
    ctx.db
      .query("lists")
      .withIndex("by_parent", (q) => q.eq("parentType", parentType).eq("parentId", parentId))
      .collect();
  const out: Doc<"lists">[] = [];
  const spaces = await ctx.db
    .query("spaces")
    .withIndex("by_parent", (q) => q.eq("parentType", s.scopeType).eq("parentId", s.scopeId))
    .collect();
  for (const space of spaces) {
    out.push(...(await byParent("space", space._id)));
    for (const folder of await ctx.db
      .query("folders")
      .withIndex("by_space", (q) => q.eq("spaceId", space._id))
      .collect()) {
      out.push(...(await byParent("folder", folder._id)));
    }
    for (const project of await ctx.db
      .query("projects")
      .withIndex("by_space", (q) => q.eq("spaceId", space._id))
      .collect()) {
      out.push(...(await byParent("project", project._id)));
    }
  }
  return out;
}

/**
 * Delete what was embedded for a record whose text changed, and say which
 * scope it was indexed in (null: it never was, so nothing is indexed again).
 */
async function forgetEmbedding(
  ctx: MutationCtx,
  parentType: "task" | "page" | "message",
  parentId: string,
): Promise<Scope | null> {
  const rows = await ctx.db
    .query("embeddings")
    .withIndex("by_parent", (q) => q.eq("parentType", parentType).eq("parentId", parentId))
    .collect();
  for (const row of rows) await ctx.db.delete(row._id);
  return rows[0] ? { scopeType: rows[0].scopeType, scopeId: rows[0].scopeId } : null;
}
