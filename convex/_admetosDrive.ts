// Admetos Drive (Admetos ADR 0053) for page images: the pure part, so the
// tests drive it with a fake fetch. Operate stores `urn:admetos:drive:file:<id>`
// in a page's markdown, never a URL; the bytes live in Operate's app space
// in the workspace's Drive, and a page shows them through a five-minute
// signed URL Drive hands back after Operate has checked the reader may see
// the page the image was uploaded to.

import {
  admetosFetch,
  basicAuth,
  BusTokenCache,
  newTraceId,
  type AdmetosBusConfig,
} from "./_admetosBus";

export { driveFileId, isDriveUrn } from "../src/lib/drive-urn";

export const DRIVE_AUDIENCE = "urn:admetos:app:drive";
export const DRIVE_APP_SCOPE = "drive:app";

export type DriveConfig = { driveUrl: string; issuer: string; clientId: string; clientSecret: string };

type Env = Record<string, string | undefined>;

function usable(raw: string): boolean {
  try {
    const u = new URL(raw);
    return u.protocol === "https:" || (u.protocol === "http:" && (u.hostname === "localhost" || u.hostname === "127.0.0.1"));
  } catch {
    return false;
  }
}

/** Null (Convex storage, as before) unless Drive and Operate's Admetos client are both configured. */
export function driveConfig(env: Env = process.env): DriveConfig | null {
  const driveUrl = env.ADMETOS_DRIVE_URL?.trim();
  const issuer = env.ADMETOS_ISSUER?.trim();
  const clientId = env.ADMETOS_CLIENT_ID?.trim();
  const clientSecret = env.ADMETOS_CLIENT_SECRET;
  if (!driveUrl || !issuer || !clientId || !clientSecret) return null;
  if (!usable(driveUrl) || !usable(issuer)) return null;
  return { driveUrl: driveUrl.replace(/\/+$/, ""), issuer: issuer.replace(/\/+$/, ""), clientId, clientSecret };
}

export type DriveDeps = { fetch: typeof fetch; now: () => number; cache: BusTokenCache };

export class DriveError extends Error {}
/** Drive cannot be used for this workspace right now (no token for it): stay on Convex storage. */
export class DriveUnavailable extends DriveError {}

/** Operate's machine token for Drive in one workspace: `drive:app`, its own app space only. */
async function driveToken(cfg: DriveConfig, orgId: string, deps: DriveDeps, traceId: string): Promise<string> {
  const key = `${cfg.issuer}|${cfg.clientId}|${orgId}|${DRIVE_APP_SCOPE}`;
  const cached = deps.cache.get(key, deps.now());
  if (cached) return cached;
  const res = await admetosFetch(
    deps.fetch,
    `${cfg.issuer}/oauth2/token`,
    {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json", authorization: basicAuth(cfg.clientId, cfg.clientSecret) },
      body: new URLSearchParams({ grant_type: "client_credentials", org: orgId, resource: DRIVE_AUDIENCE, scope: DRIVE_APP_SCOPE }).toString(),
    },
    traceId,
  );
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok || typeof json.access_token !== "string") throw new DriveUnavailable(`Drive is not available for this workspace (${typeof json.error === "string" ? json.error : res.status})`);
  const ttl = typeof json.expires_in === "number" && json.expires_in > 0 ? json.expires_in * 1000 : 5 * 60_000;
  deps.cache.set(key, json.access_token, deps.now() + ttl);
  return json.access_token;
}

async function call(cfg: DriveConfig, orgId: string, deps: DriveDeps, path: string, init: RequestInit): Promise<Record<string, unknown>> {
  const traceId = newTraceId();
  const token = await driveToken(cfg, orgId, deps, traceId);
  const res = await admetosFetch(deps.fetch, `${cfg.driveUrl}${path}`, { ...init, headers: { ...(init.headers as Record<string, string>), authorization: `Bearer ${token}`, accept: "application/json" }, redirect: "manual" }, traceId);
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw new DriveError(typeof json.message === "string" ? json.message : `Drive answered ${res.status}`);
  return json;
}

export type UploadTicket = { uploadId: string; url: string; token: string; partBytes: number; parts: number };

/** Open an upload in Operate's app space. The browser sends the parts with the ticket's credential. */
export async function startUpload(cfg: DriveConfig, orgId: string, deps: DriveDeps, file: { name: string; bytes: number; mediaType: string }): Promise<UploadTicket> {
  const t = await call(cfg, orgId, deps, "/v1/uploads", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: file.name, bytes: file.bytes, mediaType: file.mediaType }) });
  const ticket = { uploadId: String(t.uploadId), url: String(t.url), token: String(t.token), partBytes: Number(t.partBytes), parts: Number(t.parts) };
  // The parts go to Drive's own origin and nowhere else.
  if (!ticket.url.startsWith(`${cfg.driveUrl}/v1/uploads/`)) throw new DriveError("Drive answered with an upload URL that is not its own");
  return ticket;
}

/** Finish an upload. Drive answers the file; its id is what Operate records, never a value the browser sent. */
export async function completeUpload(cfg: DriveConfig, deps: DriveDeps, uploadId: string, token: string): Promise<{ fileId: string; mediaType: string }> {
  if (!/^upl_[A-Za-z0-9]{16,40}$/.test(uploadId) || !/^dut_[A-Za-z0-9]{32,64}$/.test(token)) throw new DriveError("Not an upload");
  const res = await admetosFetch(deps.fetch, `${cfg.driveUrl}/v1/uploads/${uploadId}/complete`, { method: "POST", headers: { authorization: `Bearer ${token}`, accept: "application/json" }, redirect: "manual" }, newTraceId());
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok || typeof json.id !== "string") throw new DriveError(typeof json.message === "string" ? json.message : `Drive answered ${res.status}`);
  return { fileId: json.id, mediaType: String(json.mediaType ?? "") };
}

/** A five-minute URL for the file's current version. */
export async function signedUrl(cfg: DriveConfig, orgId: string, deps: DriveDeps, fileId: string): Promise<{ url: string; expiresAt: string }> {
  const r = await call(cfg, orgId, deps, `/v1/files/${fileId}/url`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  const url = String(r.url);
  if (!url.startsWith(`${cfg.driveUrl}/c/`)) throw new DriveError("Drive answered with a URL that is not its own");
  return { url, expiresAt: String(r.expiresAt) };
}
