import { coversManifest, validManifest } from "./reviewCoverage";
import type { FunctionArgs } from "convex/server";
import { ConvexError } from "convex/values";

import { internal } from "./_generated/api";
import { httpAction } from "./_generated/server";
import {
  checkSignature,
  MAX_BODY_BYTES,
  WEBHOOK_SIGNATURE_HEADER,
} from "./_admetosInbound";

// Dedicated adapter protocol. Each key addresses exactly one installation
// generation. Never take a provider, tenant or privilege from the sender.
type Binding = {
  keyId: string;
  secret: string;
  provider: "pipes" | "govern" | "poggle";
  org: string;
  installation: string;
  remoteScope: string;
  workspaceId: string;
  spaceId: string;
  epoch: number;
  revision: number;
  reviewerId?: string;
  requiredChecks?: string[];
};
type Delivery = {
  version: 1;
  keyId: string;
  delivery: string;
  revision: number;
  payload: Record<string, unknown>;
};
const record = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);
const name = (v: unknown) =>
  typeof v === "string" && v.length > 0 && v.length <= 160;
const revision = (v: unknown) =>
  typeof v === "number" && Number.isSafeInteger(v) && v > 0;
function installed(raw: string): Binding[] | null {
  try {
    const keys: unknown = JSON.parse(raw);
    if (
      !Array.isArray(keys) ||
      !keys.length ||
      keys.length > 64 ||
      !keys.every(
        (k) =>
          record(k) &&
          [
            k.keyId,
            k.org,
            k.installation,
            k.remoteScope,
            k.workspaceId,
            k.spaceId,
          ].every(name) &&
          typeof k.secret === "string" &&
          k.secret.trim().length >= 32 &&
          (k.provider === "pipes" ||
            k.provider === "govern" ||
            (k.provider === "poggle" &&
              name(k.reviewerId) &&
              validManifest(k.requiredChecks))) &&
          typeof k.epoch === "number" &&
          Number.isSafeInteger(k.epoch) &&
          k.epoch >= 0 &&
          revision(k.revision),
      )
    )
      return null;
    if (
      new Set(keys.map((k) => k.keyId)).size !== keys.length ||
      new Set(keys.map((k) => k.secret)).size !== keys.length
    )
      return null;
    return keys;
  } catch {
    return null;
  }
}
function message(v: unknown): v is Delivery {
  return (
    record(v) &&
    Object.keys(v).length === 5 &&
    v.version === 1 &&
    name(v.keyId) &&
    name(v.delivery) &&
    revision(v.revision) &&
    record(v.payload)
  );
}
const reply = (status: number) =>
  new Response(null, { status, headers: { "cache-control": "no-store" } });
async function body(req: Request) {
  const reader = req.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let size = 0,
    raw = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return raw + decoder.decode();
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel();
      return null;
    }
    raw += decoder.decode(value, { stream: true });
  }
}

export const receiveReview = httpAction(async (ctx, req) => {
  const config = process.env.OPERATE_REVIEW_BINDINGS;
  if (!config) return reply(404);
  const keys = installed(config);
  if (!keys) return reply(503);
  if (
    req.headers.get("content-type")?.split(";")[0].trim() !== "application/json"
  )
    return reply(415);
  if (Number(req.headers.get("content-length")) > MAX_BODY_BYTES)
    return reply(413);
  let raw: string | null, data: unknown;
  try {
    raw = await body(req);
    if (raw === null) return reply(413);
    data = JSON.parse(raw);
  } catch {
    return reply(400);
  }
  if (!message(data)) return reply(400);
  const { keyId } = data;
  const selected = keys.find((k) => k.keyId === keyId);
  // A space has one link per provider. Two credentials for its same live
  // generation make rotation ambiguous. Leave unrelated links available.
  if (
    selected &&
    keys.some(
      (other) =>
        other !== selected &&
        other.spaceId === selected.spaceId &&
        other.provider === selected.provider &&
        other.epoch === selected.epoch &&
        other.revision === selected.revision,
    )
  )
    return reply(503);
  if (
    !selected ||
    (await checkSignature(
      [selected.secret],
      raw,
      req.headers.get(WEBHOOK_SIGNATURE_HEADER),
    )) !== "ok"
  )
    return reply(401);
  const {
    org,
    installation,
    remoteScope,
    workspaceId,
    spaceId,
    epoch,
    revision,
    provider,
  } = selected;
  const { delivery, version, payload } = data;
  if (revision !== data.revision) return reply(409);
  if (
    "source" in payload ||
    (provider === "poggle" && payload.reviewerId !== selected.reviewerId)
  )
    return reply(403);
  const { checks, ...fields } = payload;
  if (provider === "poggle" && fields.result === "passed") {
    if (!coversManifest(selected.requiredChecks, checks)) return reply(422);
  } else if ("checks" in payload) return reply(400);
  const args = {
    ...fields,
    source: {
      org,
      installation,
      remoteScope,
      workspaceId,
      spaceId,
      epoch,
      revision,
      delivery,
      version,
    },
  };
  // The target mutation's strict Convex validators check each provider's
  // untrusted payload and IDs. The live link is checked in that same write.
  const { providerIntake, providerAuthority, providerEvidence } = internal;
  try {
    switch (provider) {
      case "pipes":
        await ctx.runMutation(
          providerIntake.attach,
          args as FunctionArgs<typeof providerIntake.attach>,
        );
        break;
      case "govern":
        await ctx.runMutation(
          providerAuthority.record,
          args as FunctionArgs<typeof providerAuthority.record>,
        );
        break;
      case "poggle":
        await ctx.runMutation(
          providerEvidence.ingest,
          args as FunctionArgs<typeof providerEvidence.ingest>,
        );
        break;
    }
    return reply(204);
  } catch (error) {
    if (error instanceof ConvexError) return reply(409);
    if (
      error instanceof Error &&
      /ArgumentValidationError|Object contains extra field|does not match validator/.test(
        error.message,
      )
    )
      return reply(400);
    return reply(503);
  }
});
