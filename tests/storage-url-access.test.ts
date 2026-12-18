import { afterEach, describe, expect, it, vi } from "vitest";
import { convexTest } from "convex-test";
import schema from "../convex/schema";
import { api } from "../convex/_generated/api";

// `pages.urlForUpload` turns a storage id into a URL for the image a person
// just pasted. A URL is the bytes, so it must not turn an id into a URL for a
// file attached to a task the caller cannot open, or for any old file at all.

const modules = import.meta.glob("../convex/**/*.*s");

const OWNER = { subject: "user_owner", email: "owner@acme.test" };
const CREATOR = { subject: "user_creator", email: "creator@acme.test" };
const MEMBER = { subject: "user_member", email: "member@acme.test" };

async function setup() {
  const t = convexTest(schema, modules);
  const workspaceId = await t.run(async (ctx) => {
    for (const u of [OWNER, CREATOR, MEMBER]) {
      await ctx.db.insert("users", { clerkId: u.subject, email: u.email });
    }
    const workspaceId = await ctx.db.insert("workspaces", {
      name: "Acme",
      slug: "acme",
      ownerClerkId: OWNER.subject,
      createdAt: Date.now(),
    });
    for (const [u, role] of [
      [OWNER, "owner"],
      [CREATOR, "member"],
      [MEMBER, "member"],
    ] as const) {
      await ctx.db.insert("memberships", {
        workspaceId,
        userClerkId: u.subject,
        role,
        joinedAt: Date.now(),
      });
    }
    return workspaceId;
  });
  const spaceId = await t.withIdentity(CREATOR).mutation(api.spaces.create, {
    name: "Board",
    parentType: "workspace",
    parentId: workspaceId,
  });
  await t.withIdentity(CREATOR).mutation(api.spaces.updateMeta, {
    spaceId,
    private: true,
  });
  const listId = await t.withIdentity(CREATOR).mutation(api.lists.create, {
    name: "Deal",
    parentType: "space",
    parentId: spaceId,
  });
  const taskId = await t.withIdentity(CREATOR).mutation(api.tasks.create, {
    listId,
    title: "Term sheet",
  });
  return { t, taskId };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("pages.urlForUpload", () => {
  it("refuses a file attached to a task the caller cannot open", async () => {
    const { t, taskId } = await setup();
    const storageId = await t.run(async (ctx) => {
      const storageId = await ctx.storage.store(new Blob(["term sheet"]));
      await ctx.db.insert("attachments", {
        taskId,
        storageId,
        name: "terms.pdf",
        mimeType: "application/pdf",
        sizeBytes: 10,
        uploadedByActorId: CREATOR.subject,
        createdAt: Date.now(),
      });
      return storageId;
    });
    await expect(
      t.withIdentity(MEMBER).mutation(api.pages.urlForUpload, { storageId }),
    ).rejects.toThrow(/Forbidden/);
    await expect(
      t.withIdentity(CREATOR).mutation(api.pages.urlForUpload, { storageId }),
    ).resolves.toEqual(expect.any(String));
  });

  it("refuses a clip on a task the caller cannot open", async () => {
    const { t, taskId } = await setup();
    const storageId = await t.run(async (ctx) => {
      const storageId = await ctx.storage.store(new Blob(["clip"]));
      await ctx.db.insert("clips", {
        parentType: "task",
        parentId: taskId,
        authorClerkId: CREATOR.subject,
        storageId,
        createdAt: Date.now(),
      });
      return storageId;
    });
    await expect(
      t.withIdentity(MEMBER).mutation(api.pages.urlForUpload, { storageId }),
    ).rejects.toThrow(/Forbidden/);
  });

  it("answers for a file just uploaded, and not for an old one", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-01T10:00:00Z"));
    const { t } = await setup();
    const storageId = await t.run((ctx) =>
      ctx.storage.store(new Blob(["pasted image"])),
    );
    await expect(
      t.withIdentity(MEMBER).mutation(api.pages.urlForUpload, { storageId }),
    ).resolves.toEqual(expect.any(String));

    vi.setSystemTime(new Date("2026-12-01T12:00:00Z"));
    await expect(
      t.withIdentity(MEMBER).mutation(api.pages.urlForUpload, { storageId }),
    ).rejects.toThrow(/Forbidden/);
  });
});
