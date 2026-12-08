import { ConvexError, v } from "convex/values";
import { action, internalMutation, internalQuery, query } from "./_generated/server";
import type { Id } from "./_generated/dataModel";
import { internal } from "./_generated/api";
import { requireIdentity, requirePageAccess } from "./_authz";
import { BusTokenCache } from "./_admetosBus";
import {
  completeUpload,
  driveConfig,
  driveFileId,
  DriveError,
  DriveUnavailable,
  signedUrl,
  startUpload,
  type DriveDeps,
} from "./_admetosDrive";

// Page images in Admetos Drive (Admetos ADR 0053), when it is configured and
// the page's workspace mirrors an Admetos org. Otherwise the editor keeps
// Convex storage (pages.generateUploadUrl), exactly as before.
//
// Who may see an image is decided here, by the page it was uploaded to:
// Drive keeps it in Operate's app space, which no member reaches directly,
// and hands Operate a five-minute URL only after this file checked the page.

const cache = new BusTokenCache();
const deps = (): DriveDeps => ({ fetch: (i, init) => fetch(i, init), now: Date.now, cache });

const MAX_IMAGE_BYTES = 25 * 1024 * 1024;

/** The Admetos org behind a page the caller may read, or null when Drive cannot hold its images. */
export const pageDriveOrg = internalQuery({
  args: { pageId: v.id("pages") },
  handler: async (ctx, { pageId }) => {
    const { page, subject } = await requirePageAccess(ctx, pageId);
    if (page.scopeType !== "workspace") return { orgId: null, subject };
    const ws = await ctx.db.get(page.scopeId as Id<"workspaces">);
    return { orgId: ws?.admetosOrgId ?? null, subject };
  },
});

/** Whether new images on this page go to Drive. The editor asks once. */
export const enabledForPage = query({
  args: { pageId: v.id("pages") },
  handler: async (ctx, { pageId }) => {
    if (!driveConfig()) return false;
    const { page } = await requirePageAccess(ctx, pageId);
    if (page.scopeType !== "workspace") return false;
    const ws = await ctx.db.get(page.scopeId as Id<"workspaces">);
    return !!ws?.admetosOrgId;
  },
});

export const recordStart = internalMutation({
  args: { uploadId: v.string(), pageId: v.id("pages"), orgId: v.string(), by: v.string() },
  handler: async (ctx, a) => {
    await ctx.db.insert("driveImages", { uploadId: a.uploadId, pageId: a.pageId, orgId: a.orgId, uploadedBy: a.by, createdAt: Date.now() });
  },
});

export const pendingUpload = internalQuery({
  args: { uploadId: v.string() },
  handler: async (ctx, { uploadId }) => {
    return await ctx.db.query("driveImages").withIndex("by_upload", (q) => q.eq("uploadId", uploadId)).unique();
  },
});

export const recordFile = internalMutation({
  args: { uploadId: v.string(), fileId: v.string() },
  handler: async (ctx, { uploadId, fileId }) => {
    const row = await ctx.db.query("driveImages").withIndex("by_upload", (q) => q.eq("uploadId", uploadId)).unique();
    if (row && !row.fileId) await ctx.db.patch(row._id, { fileId });
  },
});

export const imageByFile = internalQuery({
  args: { fileId: v.string() },
  handler: async (ctx, { fileId }) => {
    return await ctx.db.query("driveImages").withIndex("by_file", (q) => q.eq("fileId", fileId)).first();
  },
});

/** Start an image upload for a page. Null: Drive is not on for it, use Convex storage. */
export const startImageUpload = action({
  args: { pageId: v.id("pages"), name: v.string(), bytes: v.number(), mediaType: v.string() },
  handler: async (ctx, a): Promise<{ uploadId: string; url: string; token: string; partBytes: number; parts: number } | null> => {
    const cfg = driveConfig();
    if (!cfg) return null;
    const { orgId, subject } = await ctx.runQuery(internal.drive.pageDriveOrg, { pageId: a.pageId });
    if (!orgId) return null;
    if (!a.mediaType.startsWith("image/")) throw new ConvexError("Only images go into a page");
    if (!Number.isSafeInteger(a.bytes) || a.bytes <= 0 || a.bytes > MAX_IMAGE_BYTES) throw new ConvexError("An image may be at most 25 MB");
    try {
      const ticket = await startUpload(cfg, orgId, deps(), { name: a.name.slice(0, 200).replace(/[/\\]/g, "-") || "image", bytes: a.bytes, mediaType: a.mediaType });
      await ctx.runMutation(internal.drive.recordStart, { uploadId: ticket.uploadId, pageId: a.pageId, orgId, by: subject });
      return ticket;
    } catch (err) {
      if (err instanceof DriveUnavailable) {
        console.warn(`drive: unavailable for ${orgId}; image stays in Convex storage: ${err.message}`);
        return null;
      }
      if (err instanceof DriveError) throw new ConvexError(err.message);
      throw err;
    }
  },
});

/** Finish an upload this person started on this page. Answers the URN to write into the markdown. */
export const finishImageUpload = action({
  args: { pageId: v.id("pages"), uploadId: v.string(), token: v.string() },
  handler: async (ctx, a): Promise<string> => {
    const cfg = driveConfig();
    if (!cfg) throw new ConvexError("Drive is not configured");
    const { subject } = await ctx.runQuery(internal.drive.pageDriveOrg, { pageId: a.pageId });
    const row = await ctx.runQuery(internal.drive.pendingUpload, { uploadId: a.uploadId });
    if (!row || row.pageId !== a.pageId || row.uploadedBy !== subject) throw new ConvexError("No such upload");
    try {
      const { fileId } = await completeUpload(cfg, deps(), a.uploadId, a.token);
      await ctx.runMutation(internal.drive.recordFile, { uploadId: a.uploadId, fileId });
      return `urn:admetos:drive:file:${fileId}`;
    } catch (err) {
      if (err instanceof DriveError) throw new ConvexError(err.message);
      throw err;
    }
  },
});

/** A five-minute URL for an image, for a reader of the page it was uploaded to. Null for anyone else. */
export const imageUrl = action({
  args: { urn: v.string() },
  handler: async (ctx, { urn }): Promise<string | null> => {
    await ctx.runQuery(internal.drive.whoami, {});
    const cfg = driveConfig();
    const fileId = driveFileId(urn);
    if (!cfg || !fileId) return null;
    const row = await ctx.runQuery(internal.drive.imageByFile, { fileId });
    if (!row) return null;
    try {
      await ctx.runQuery(internal.drive.pageDriveOrg, { pageId: row.pageId });
    } catch {
      return null;
    }
    try {
      return (await signedUrl(cfg, row.orgId, deps(), fileId)).url;
    } catch (err) {
      if (err instanceof DriveError) return null;
      throw err;
    }
  },
});

export const whoami = internalQuery({
  args: {},
  handler: async (ctx) => (await requireIdentity(ctx)).subject,
});
