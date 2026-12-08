import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { convexTest } from "convex-test";
import schema from "../convex/schema";
import { api } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { sendParts } from "../src/lib/drive-upload";
import { driveFileId, isDriveUrn } from "../src/lib/drive-urn";

// Page images in Admetos Drive (Admetos ADR 0053), from the outside: the real
// Convex functions against a fake issuer and a fake Drive answered from this
// file. Nothing here touches the network.

const modules = import.meta.glob("../convex/**/*.*s");

const ISSUER = "https://accounts.test";
const DRIVE = "https://drive.test";
const ORG = "org_acme0001";
const ADA = { subject: "user_ada", email: "ada@acme.test" };
const BOB = { subject: "user_bob", email: "bob@acme.test" };
const OUTSIDER = { subject: "user_eve", email: "eve@other.test" };
const UPLOAD = "upl_" + "u".repeat(20);
const UTOKEN = "dut_" + "t".repeat(40);
const FILE = "fil_" + "f".repeat(20);
const URN = `urn:admetos:drive:file:${FILE}`;

type Seen = { method: string; url: string; body: string; auth: string | null };

function fakeAdmetos() {
  const seen: Seen[] = [];
  const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const body = typeof init?.body === "string" ? init.body : "";
    const auth = new Headers(init?.headers).get("authorization");
    seen.push({ method: init?.method ?? "GET", url, body, auth });
    expect(new Headers(init?.headers).get("traceparent")).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
    if (url === `${ISSUER}/oauth2/token`) return Response.json({ access_token: "drive-app-token", token_type: "Bearer", expires_in: 300 });
    if (auth !== "Bearer drive-app-token" && !url.endsWith("/complete")) return Response.json({ error: "invalid_token" }, { status: 401 });
    if (url === `${DRIVE}/v1/uploads`) return Response.json({ uploadId: UPLOAD, url: `${DRIVE}/v1/uploads/${UPLOAD}`, token: UTOKEN, partBytes: 8 * 1024 * 1024, parts: 1, expiresAt: "2026-12-09T00:00:00Z" }, { status: 201 });
    if (url === `${DRIVE}/v1/uploads/${UPLOAD}/complete`) {
      if (auth !== `Bearer ${UTOKEN}`) return Response.json({ error: "not_found" }, { status: 404 });
      return Response.json({ id: FILE, urn: URN, mediaType: "image/png" });
    }
    if (url === `${DRIVE}/v1/files/${FILE}/url`) return Response.json({ url: `${DRIVE}/c/${FILE}/ver_x?exp=1&d=i&sig=abc`, expiresAt: "2026-12-08T12:05:00Z" });
    return Response.json({ error: "not_found" }, { status: 404 });
  });
  return { seen, fetchMock };
}

async function seed(t: ReturnType<typeof convexTest>) {
  return await t.run(async (ctx) => {
    for (const u of [ADA, BOB, OUTSIDER]) await ctx.db.insert("users", { clerkId: u.subject, email: u.email });
    const workspaceId = await ctx.db.insert("workspaces", { name: "Acme", slug: "acme", ownerClerkId: ADA.subject, createdAt: Date.now(), admetosOrgId: ORG });
    for (const u of [ADA, BOB]) await ctx.db.insert("memberships", { workspaceId, userClerkId: u.subject, role: u === ADA ? "owner" : "member", joinedAt: Date.now() });
    const page = (scopeType: "user" | "workspace", scopeId: string) =>
      ctx.db.insert("pages", { title: "Plan", markdown: "", scopeType, scopeId, position: 0, createdByActorId: ADA.subject, createdByName: "Ada", createdAt: Date.now(), updatedAt: Date.now() });
    return { pageId: await page("workspace", workspaceId), personalPageId: await page("user", ADA.subject) };
  });
}

beforeEach(() => {
  process.env.ADMETOS_DRIVE_URL = DRIVE;
  process.env.ADMETOS_ISSUER = ISSUER;
  process.env.ADMETOS_CLIENT_ID = "operate";
  process.env.ADMETOS_CLIENT_SECRET = "test-client-secret";
});
afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.ADMETOS_DRIVE_URL;
});

describe("page images in Admetos Drive", () => {
  it("uploads into Operate's app space and writes the file's URN, recording the id Drive answered", async () => {
    const t = convexTest(schema, modules);
    const { pageId } = await seed(t);
    const { seen, fetchMock } = fakeAdmetos();
    vi.stubGlobal("fetch", fetchMock);
    expect(await t.withIdentity(ADA).query(api.drive.enabledForPage, { pageId })).toBe(true);
    const ticket = await t.withIdentity(ADA).action(api.drive.startImageUpload, { pageId, name: "shot.png", bytes: 8, mediaType: "image/png" });
    expect(ticket).toMatchObject({ uploadId: UPLOAD, token: UTOKEN, parts: 1 });
    const token = new URLSearchParams(seen[0]!.body);
    expect(Object.fromEntries(token)).toMatchObject({ grant_type: "client_credentials", org: ORG, resource: "urn:admetos:app:drive", scope: "drive:app" });
    expect(JSON.parse(seen[1]!.body)).toEqual({ name: "shot.png", bytes: 8, mediaType: "image/png" });
    // Someone else cannot finish Ada's upload, even on the same page.
    await expect(t.withIdentity(BOB).action(api.drive.finishImageUpload, { pageId, uploadId: UPLOAD, token: UTOKEN })).rejects.toThrow(/No such upload/);
    const urn = await t.withIdentity(ADA).action(api.drive.finishImageUpload, { pageId, uploadId: UPLOAD, token: UTOKEN });
    expect(urn).toBe(URN);
    const row = await t.run((ctx) => ctx.db.query("driveImages").withIndex("by_file", (q) => q.eq("fileId", FILE)).unique());
    expect(row).toMatchObject({ pageId, orgId: ORG, uploadedBy: ADA.subject, fileId: FILE });
  });

  it("shows an image only to readers of the page it was uploaded to", async () => {
    const t = convexTest(schema, modules);
    const { pageId } = await seed(t);
    await t.run((ctx) => ctx.db.insert("driveImages", { uploadId: UPLOAD, fileId: FILE, pageId, orgId: ORG, uploadedBy: ADA.subject, createdAt: Date.now() }));
    const { fetchMock } = fakeAdmetos();
    vi.stubGlobal("fetch", fetchMock);
    expect(await t.withIdentity(BOB).action(api.drive.imageUrl, { urn: URN })).toBe(`${DRIVE}/c/${FILE}/ver_x?exp=1&d=i&sig=abc`);
    expect(await t.withIdentity(OUTSIDER).action(api.drive.imageUrl, { urn: URN })).toBeNull();
    expect(await t.withIdentity(BOB).action(api.drive.imageUrl, { urn: `urn:admetos:drive:file:fil_${"z".repeat(20)}` })).toBeNull();
    expect(await t.withIdentity(BOB).action(api.drive.imageUrl, { urn: "https://elsewhere.test/x.png" })).toBeNull();
    await expect(t.action(api.drive.imageUrl, { urn: URN })).rejects.toThrow();
  });

  it("refuses what is not an image and stays on Convex storage for personal pages and when Drive is not configured", async () => {
    const t = convexTest(schema, modules);
    const { pageId, personalPageId } = await seed(t);
    const { seen, fetchMock } = fakeAdmetos();
    vi.stubGlobal("fetch", fetchMock);
    await expect(t.withIdentity(ADA).action(api.drive.startImageUpload, { pageId, name: "x.html", bytes: 8, mediaType: "text/html" })).rejects.toThrow(/Only images/);
    expect(await t.withIdentity(ADA).query(api.drive.enabledForPage, { pageId: personalPageId })).toBe(false);
    expect(await t.withIdentity(ADA).action(api.drive.startImageUpload, { pageId: personalPageId, name: "a.png", bytes: 8, mediaType: "image/png" })).toBeNull();
    await expect(t.withIdentity(OUTSIDER).action(api.drive.startImageUpload, { pageId, name: "a.png", bytes: 8, mediaType: "image/png" })).rejects.toThrow();
    delete process.env.ADMETOS_DRIVE_URL;
    expect(await t.withIdentity(ADA).query(api.drive.enabledForPage, { pageId })).toBe(false);
    expect(await t.withIdentity(ADA).action(api.drive.startImageUpload, { pageId, name: "a.png", bytes: 8, mediaType: "image/png" })).toBeNull();
    expect(seen).toEqual([]);
  });

  it("stays on Convex storage when Accounts gives Operate no Drive token for the workspace", async () => {
    const t = convexTest(schema, modules);
    const { pageId } = await seed(t);
    process.env.ADMETOS_CLIENT_ID = "operate-without-drive";
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: "invalid_scope" }, { status: 400 })));
    expect(await t.withIdentity(ADA).action(api.drive.startImageUpload, { pageId, name: "a.png", bytes: 8, mediaType: "image/png" })).toBeNull();
  });
});

describe("the browser's half", () => {
  it("sends fixed-size parts to Drive with the upload credential, each sent again once", async () => {
    const calls: { url: string; size: number; auth: string | null }[] = [];
    let failOnce = true;
    const doFetch = (async (url: string, init?: RequestInit) => {
      calls.push({ url, size: (init?.body as Blob).size, auth: new Headers(init?.headers).get("authorization") });
      if (url.endsWith("/parts/2") && failOnce) {
        failOnce = false;
        return new Response(null, { status: 503 });
      }
      return Response.json({ ok: true });
    }) as typeof fetch;
    await sendParts(new Blob([new Uint8Array(25)]), { uploadId: UPLOAD, url: `${DRIVE}/v1/uploads/${UPLOAD}`, token: UTOKEN, partBytes: 10, parts: 3 }, doFetch);
    expect(calls.map((c) => [c.url.split("/").pop(), c.size])).toEqual([["1", 10], ["2", 10], ["2", 10], ["3", 5]]);
    expect(new Set(calls.map((c) => c.auth))).toEqual(new Set([`Bearer ${UTOKEN}`]));
  });

  it("reads a URN, and only a URN, as a Drive file", () => {
    expect(isDriveUrn(URN)).toBe(true);
    expect(driveFileId(URN)).toBe(FILE);
    expect(isDriveUrn("https://drive.test/c/x")).toBe(false);
    expect(isDriveUrn(`${URN}?x`)).toBe(false);
  });
});

export type { Id };
