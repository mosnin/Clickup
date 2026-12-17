import { describe, expect, it } from "vitest";
import { convexTest } from "convex-test";
import schema from "../convex/schema";
import { api, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";

// A private space is closed to every workspace member who is not its creator,
// a listed member or the workspace owner. Each read below aggregates across a
// workspace, so each one has to ask `canAccessSpace` (through `visibleSpaces`)
// rather than stopping at workspace membership. The probe is one title that
// must never appear in what an excluded member is handed.

const modules = import.meta.glob("../convex/**/*.*s");

const OWNER = { subject: "user_owner", email: "owner@acme.test" };
const CREATOR = { subject: "user_creator", email: "creator@acme.test" };
const ADMIN = { subject: "user_admin", email: "admin@acme.test" };
const MEMBER = { subject: "user_member", email: "member@acme.test" };

const SECRET = "Zephyr acquisition";

async function seed() {
  const t = convexTest(schema, modules);
  const workspaceId = await t.run(async (ctx) => {
    for (const u of [OWNER, CREATOR, ADMIN, MEMBER]) {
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
      [ADMIN, "admin"],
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

  const secretSpaceId = await t.withIdentity(CREATOR).mutation(api.spaces.create, {
    name: `${SECRET} space`,
    parentType: "workspace",
    parentId: workspaceId,
  });
  await t.withIdentity(CREATOR).mutation(api.spaces.updateMeta, {
    spaceId: secretSpaceId,
    private: true,
  });
  const secretListId = await t.withIdentity(CREATOR).mutation(api.lists.create, {
    name: `${SECRET} list`,
    parentType: "space",
    parentId: secretSpaceId,
  });
  const secretTaskId = await t.withIdentity(CREATOR).mutation(api.tasks.create, {
    listId: secretListId,
    title: `${SECRET} task`,
  });

  const openSpaceId = await t.withIdentity(CREATOR).mutation(api.spaces.create, {
    name: "Open space",
    parentType: "workspace",
    parentId: workspaceId,
  });
  const openListId = await t.withIdentity(CREATOR).mutation(api.lists.create, {
    name: "Open list",
    parentType: "space",
    parentId: openSpaceId,
  });
  const openTaskId = await t.withIdentity(CREATOR).mutation(api.tasks.create, {
    listId: openListId,
    title: "Zephyr kickoff",
  });

  return { t, workspaceId, secretTaskId, openTaskId };
}

describe("private spaces stay private on aggregate reads", () => {
  it("the command palette's task search", async () => {
    const { t } = await seed();
    const member = await t
      .withIdentity(MEMBER)
      .query(api.tasks.quickSearch, { text: "zephyr" });
    expect(member.map((r) => r.title)).toEqual(["Zephyr kickoff"]);

    const creator = await t
      .withIdentity(CREATOR)
      .query(api.tasks.quickSearch, { text: "zephyr" });
    expect(creator.map((r) => r.title).sort()).toEqual(
      [`${SECRET} task`, "Zephyr kickoff"].sort(),
    );
  });

  it("the composer's # menu", async () => {
    const { t, workspaceId } = await seed();
    const member = await t
      .withIdentity(MEMBER)
      .query(api.chat.referenceTargets, {
        scopeType: "workspace",
        scopeId: workspaceId,
      });
    expect(JSON.stringify(member)).not.toContain(SECRET);
    expect(member.map((r) => r.label)).toContain("Open list");

    const owner = await t
      .withIdentity(OWNER)
      .query(api.chat.referenceTargets, {
        scopeType: "workspace",
        scopeId: workspaceId,
      });
    expect(owner.map((r) => r.label)).toContain(`${SECRET} list`);
  });

  it("the workspace export by an admin who is not in the space", async () => {
    const { t, workspaceId } = await seed();
    const admin = await t
      .withIdentity(ADMIN)
      .query(api.dataExport.exportWorkspace, { workspaceId });
    expect(JSON.stringify(admin)).not.toContain(SECRET);
    expect(JSON.stringify(admin)).toContain("Zephyr kickoff");

    // The owner can enter every private space, so the owner's export is whole.
    const owner = await t
      .withIdentity(OWNER)
      .query(api.dataExport.exportWorkspace, { workspaceId });
    expect(JSON.stringify(owner)).toContain(`${SECRET} task`);
  });

  it("Home's project cards and ticker", async () => {
    const { t } = await seed();
    const member = await t.withIdentity(MEMBER).query(api.homeOverview.get, {});
    expect(JSON.stringify(member)).not.toContain(SECRET);
    expect(JSON.stringify(member)).toContain("Zephyr kickoff");

    const creator = await t.withIdentity(CREATOR).query(api.homeOverview.get, {});
    expect(JSON.stringify(creator)).toContain(`${SECRET} task`);
  });

  it("Brain sources", async () => {
    const { t, workspaceId, secretTaskId, openTaskId } = await seed();
    const hits = [
      { parentType: "task" as const, parentId: secretTaskId as string, textPreview: `${SECRET} task` },
      { parentType: "task" as const, parentId: openTaskId as string, textPreview: "Zephyr kickoff" },
    ];
    const member = await t
      .withIdentity(MEMBER)
      .query(internal.aiDb._filterHitsForViewer, { hits });
    expect(member.map((h) => h.textPreview)).toEqual(["Zephyr kickoff"]);

    const creator = await t
      .withIdentity(CREATOR)
      .query(internal.aiDb._filterHitsForViewer, { hits });
    expect(creator).toHaveLength(2);

    // A comment on the private task is private too.
    const messageId = await t.run(async (ctx) =>
      ctx.db.insert("messages", {
        parentType: "task",
        parentId: secretTaskId,
        authorClerkId: CREATOR.subject,
        body: `${SECRET} terms`,
        createdAt: Date.now(),
      } as never),
    );
    const comment = await t
      .withIdentity(MEMBER)
      .query(internal.aiDb._filterHitsForViewer, {
        hits: [
          {
            parentType: "message",
            parentId: messageId as Id<"messages">,
            textPreview: `${SECRET} terms`,
          },
        ],
      });
    expect(comment).toEqual([]);
    void workspaceId;
  });
});
