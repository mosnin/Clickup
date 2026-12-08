// The edge of Operate's rate limits (ADR 0062): who a request comes from,
// how much of its body is read, and how a refusal is answered. The counting
// itself is in Convex (convex/_rateLimit.ts), so every serverless instance
// shares one count.

/** The stable code of every refusal for rate. Same value as convex/_rateLimit.ts RATE_LIMITED. */
export const RATE_LIMITED = "rate_limited";
/** The JSON-RPC error code of a refused MCP request (the Admetos gateway's). */
export const RATE_LIMITED_RPC_CODE = -32029;

/** Body caps by route class, in bytes. */
export const OAUTH_BODY_CAP = 16 * 1024;
export const MCP_BODY_CAP = 1024 * 1024;

/**
 * The bucket an address counts in: IPv4 as is, IPv6 by its /64 (one
 * subscriber normally holds a whole /64). Read from the header our host
 * sets: Vercel writes X-Forwarded-For, the client's address first.
 */
export function clientAddress(request: Request): string {
  const raw =
    request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    request.headers.get("x-real-ip")?.trim() ||
    "";
  return addressBucket(raw);
}

export function addressBucket(ip: string): string {
  const v = ip.trim().toLowerCase();
  if (!v) return "unknown";
  if (!v.includes(":")) return v.slice(0, 64);
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(v);
  if (mapped) return mapped[1]!;
  const [head = "", tail] = v.split("::", 2);
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const missing = Math.max(0, 8 - left.length - right.length);
  const groups =
    tail === undefined
      ? left
      : [...left, ...Array<string>(missing).fill("0"), ...right];
  return `${groups
    .slice(0, 4)
    .map((g) => (g || "0").replace(/^0+(?=.)/, ""))
    .join(":")}::/64`;
}

/** What a public Convex mutation needs to count a failure under the caller's address (convex/_rateLimit.ts proxiedSubject). */
export function failureSource(request: Request) {
  const proxySecret = process.env.DEVICE_PROXY_SECRET;
  return {
    clientIp: clientAddress(request),
    ...(proxySecret ? { proxySecret } : {}),
  };
}

/**
 * The refusal: 429, `Retry-After` in whole seconds and the same wait in the
 * body. A JSON-RPC request gets a JSON-RPC error with code -32029.
 */
export function rateLimited(
  retryAfterSeconds: number,
  opts: {
    rpcId?: string | number | null;
    description?: string;
    headers?: Record<string, string>;
  } = {},
): Response {
  const wait = Math.max(1, Math.ceil(retryAfterSeconds));
  const body =
    opts.rpcId !== undefined
      ? {
          jsonrpc: "2.0",
          id: opts.rpcId,
          error: {
            code: RATE_LIMITED_RPC_CODE,
            message: `Too many requests. Retry after ${wait} seconds.`,
            data: { error: RATE_LIMITED, retryAfter: wait },
          },
        }
      : {
          error: RATE_LIMITED,
          error_description:
            opts.description ?? `Too many requests. Retry after ${wait} seconds.`,
          retryAfter: wait,
        };
  return Response.json(body, {
    status: 429,
    headers: {
      "Cache-Control": "no-store",
      "Retry-After": String(wait),
      ...opts.headers,
    },
  });
}

/**
 * The request with its body read up to `cap` bytes, or null when it is
 * larger, whatever Content-Length says (a chunked body has none). The copy
 * keeps the method, URL and headers, so a route reads it as it would the
 * original.
 */
export async function cappedRequest(
  request: Request,
  cap: number,
): Promise<Request | null> {
  if (Number(request.headers.get("content-length") ?? 0) > cap) return null;
  if (!request.body) return request;
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > cap) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const body = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    body.set(c, at);
    at += c.byteLength;
  }
  const headers = new Headers(request.headers);
  headers.delete("content-length");
  return new Request(request.url, {
    method: request.method,
    headers,
    body,
  });
}

/** 413 for a body over its route's cap. */
export function bodyTooLarge(headers: Record<string, string> = {}): Response {
  return Response.json(
    { error: "invalid_request", error_description: "Request body is too large" },
    { status: 413, headers: { "Cache-Control": "no-store", ...headers } },
  );
}
