import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { convexTest } from "convex-test";
import schema from "../convex/schema";
import { api } from "../convex/_generated/api";

// An Admetos ID token names exactly one organization. users.ensureCurrent
// mirrors it as a workspace and keeps the caller's membership at the role
// the token says, so Admetos stays the source of truth for who is in it.

const modules = import.meta.glob("../convex/**/*.*s");
const ISSUER = "https://accounts.test";
const ORG = { id: "org_acme0001", slug: "acme", name: "Acme" };

function admetos(
  sub: string,
  role: "owner" | "admin" | "member",
  membershipVersion?: number,
) {
  return {
    subject: sub,
    issuer: ISSUER,
    email: `${sub}@acme.test`,
    emailVerified: true,
    name: sub,
    org: {
      ...ORG,
      role,
      ...(membershipVersion === undefined ? {} : { membershipVersion }),
    },
  };
}

const saved = {
  issuer: process.env.ADMETOS_ISSUER,
  secret: process.env.ADMETOS_BACKCHANNEL_SECRET,
};
beforeAll(() => {
  process.env.ADMETOS_ISSUER = ISSUER;
  process.env.ADMETOS_BACKCHANNEL_SECRET = "b".repeat(40);
});
afterAll(() => {
  if (saved.issuer === undefined) delete process.env.ADMETOS_ISSUER;
  else process.env.ADMETOS_ISSUER = saved.issuer;
  if (saved.secret === undefined) delete process.env.ADMETOS_BACKCHANNEL_SECRET;
  else process.env.ADMETOS_BACKCHANNEL_SECRET = saved.secret;
});

async function state(t: ReturnType<typeof convexTest>) {
  return await t.run(async (ctx) => {
    const workspaces = await ctx.db.query("workspaces").collect();
    const memberships = await ctx.db.query("memberships").collect();
    const users = await ctx.db.query("users").collect();
    return { workspaces, memberships, users };
  });
}

describe("Admetos org → workspace", () => {
  it("creates the workspace and an owner membership for the org owner", async () => {
    const t = convexTest(schema, modules);
    await t.withIdentity(admetos("usr_owner001", "owner")).mutation(
      api.users.ensureCurrent,
      {},
    );
    await t.withIdentity(admetos("usr_owner001", "owner")).mutation(
      api.users.ensureCurrent,
      {},
    );

    const { workspaces, memberships, users } = await state(t);
    expect(workspaces).toHaveLength(1);
    expect(workspaces[0]).toMatchObject({
      name: "Acme",
      slug: "acme",
      admetosOrgId: ORG.id,
      ownerClerkId: "usr_owner001",
    });
    expect(memberships).toEqual([
      expect.objectContaining({ userClerkId: "usr_owner001", role: "owner" }),
    ]);
    // The ID token's email_verified is a signed assertion, unlike the
    // self-healing Clerk path.
    expect(users[0]).toMatchObject({ clerkId: "usr_owner001", emailVerified: true });
  });

  it("maps admin and member roles and follows role changes", async () => {
    const t = convexTest(schema, modules);
    await t.withIdentity(admetos("usr_owner001", "owner")).mutation(api.users.ensureCurrent, {});
    await t.withIdentity(admetos("usr_admin001", "admin")).mutation(api.users.ensureCurrent, {});
    await t.withIdentity(admetos("usr_membr001", "member")).mutation(api.users.ensureCurrent, {});

    let { workspaces, memberships } = await state(t);
    expect(workspaces).toHaveLength(1);
    const roles = Object.fromEntries(memberships.map((m) => [m.userClerkId, m.role]));
    expect(roles).toEqual({
      usr_owner001: "owner",
      usr_admin001: "admin",
      usr_membr001: "member",
    });

    // Demoted in Admetos: the next sign-in narrows Operate's membership too.
    await t.withIdentity(admetos("usr_admin001", "member")).mutation(api.users.ensureCurrent, {});
    ({ memberships } = await state(t));
    expect(memberships.find((m) => m.userClerkId === "usr_admin001")!.role).toBe("member");
  });

  it("holds ownership open until the org owner arrives, and drops it on demotion", async () => {
    const t = convexTest(schema, modules);
    await t.withIdentity(admetos("usr_membr001", "member")).mutation(api.users.ensureCurrent, {});
    let { workspaces } = await state(t);
    expect(workspaces[0].ownerClerkId).not.toBe("usr_membr001");

    await t.withIdentity(admetos("usr_owner001", "owner")).mutation(api.users.ensureCurrent, {});
    ({ workspaces } = await state(t));
    expect(workspaces[0].ownerClerkId).toBe("usr_owner001");

    await t.withIdentity(admetos("usr_owner001", "admin")).mutation(api.users.ensureCurrent, {});
    ({ workspaces } = await state(t));
    expect(workspaces[0].ownerClerkId).not.toBe("usr_owner001");
  });

  it("applies a token's role only if its membership version is not older than one already applied", async () => {
    const t = convexTest(schema, modules);
    const signIn = (role: "owner" | "admin" | "member", v?: number) =>
      t.withIdentity(admetos("usr_ada000001", role, v)).mutation(api.users.ensureCurrent, {});
    const role = async () => (await state(t)).memberships.map((m) => m.role);

    await signIn("admin", 3);
    expect(await role()).toEqual(["admin"]);
    // An older token, still unexpired, from before the change to admin.
    await signIn("member", 2);
    expect(await role()).toEqual(["admin"]);
    // A token without a version, once a stamped one applied.
    await signIn("member");
    expect(await role()).toEqual(["admin"]);
    // The same version and a newer one apply.
    await signIn("admin", 3);
    await signIn("owner", 4);
    expect(await role()).toEqual(["owner"]);
    expect((await state(t)).workspaces[0]!.ownerClerkId).toBe("usr_ada000001");
  });

  it("keeps applying unstamped tokens while no stamped one has been", async () => {
    const t = convexTest(schema, modules);
    await t.withIdentity(admetos("usr_ada000001", "admin")).mutation(api.users.ensureCurrent, {});
    await t.withIdentity(admetos("usr_ada000001", "member")).mutation(api.users.ensureCurrent, {});
    expect((await state(t)).memberships.map((m) => m.role)).toEqual(["member"]);
  });

  it("ignores an org claim from any issuer other than Admetos", async () => {
    const t = convexTest(schema, modules);
    await t
      .withIdentity({ ...admetos("user_clerk01", "owner"), issuer: "https://clerk.test" })
      .mutation(api.users.ensureCurrent, {});
    const { workspaces, memberships, users } = await state(t);
    expect(workspaces).toHaveLength(0);
    expect(memberships).toHaveLength(0);
    expect(users[0].emailVerified).toBe(false);
  });
});

describe("Admetos back-channel deny-list", () => {
  it("records a sid only for the holder of the shared secret", async () => {
    const t = convexTest(schema, modules);
    await expect(
      t.mutation(api.users.revokeAdmetosSession, { secret: "wrong", sid: "sid-1" }),
    ).rejects.toThrow();
    expect(await t.query(api.users.isAdmetosSessionRevoked, { sid: "sid-1" })).toBe(false);

    await t.mutation(api.users.revokeAdmetosSession, {
      secret: "b".repeat(40),
      sid: "sid-1",
      sub: "usr_owner001",
    });
    expect(await t.query(api.users.isAdmetosSessionRevoked, { sid: "sid-1" })).toBe(true);
    expect(await t.query(api.users.isAdmetosSessionRevoked, { sid: "sid-2" })).toBe(false);
  });
});
