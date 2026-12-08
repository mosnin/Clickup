import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { continueTrace } from "../convex/_admetosBus";
import {
  RECEIPT_ID_HEADER,
  splitReceipt,
  splitTrace,
  withReceipt,
  withTrace,
} from "../convex/_admetosTrace";

// /api/mcp continues the caller's W3C trace: a valid incoming `traceparent`
// keeps its trace id, anything else starts a new one, and every credential
// the request hands Convex carries that trace, so whatever a tool call
// publishes goes out on it (tests/admetos-trace.test.ts follows it from
// there to the bus). The Convex side is mocked here: what matters is what
// the route sends it.

const gateTraces: (string | undefined)[] = [];
vi.mock("@/lib/admetos/agent-token", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  admetosTokenGate: async (req: Request, traceId?: string) => {
    gateTraces.push(traceId);
    const bearer = req.headers.get("authorization") ?? "";
    if (bearer === "Bearer admetos-agent") return { kind: "agent" };
    if (bearer === "Bearer admetos-person") return { kind: "person" };
    return { kind: "operate" };
  },
}));
const credentials: string[] = [];
function record(args: Record<string, unknown>) {
  const c = args.apiKey ?? args.token;
  if (typeof c === "string") credentials.push(c);
}
vi.mock("convex/browser", () => ({
  ConvexHttpClient: class {
    async query(_ref: unknown, args: Record<string, unknown>) {
      record(args);
      return { userId: "usr_test", agentId: "agent_test" };
    }
    async mutation(_ref: unknown, args: Record<string, unknown>) {
      record(args);
      return { agentId: "agent_test" };
    }
  },
}));
process.env.NEXT_PUBLIC_CONVEX_URL ??= "https://placeholder-000.convex.cloud";

const route = await import("../src/app/api/[transport]/route");

const INCOMING = "4bf92f3577b34da6a3ce929d0e0e4736";
const VALID = `00-${INCOMING}-00f067aa0ba902b7-01`;

let lines: string[];
beforeEach(() => {
  gateTraces.length = 0;
  credentials.length = 0;
  lines = [];
  vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => {
    lines.push(a.map(String).join(" "));
  });
});
afterEach(() => vi.restoreAllMocks());

async function call(bearer: string, traceparent?: string, extra: Record<string, string> = {}) {
  const res = await route.POST(
    new Request("https://operate.to/api/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${bearer}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(traceparent !== undefined ? { traceparent } : {}),
        ...extra,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "whoami", arguments: {} },
      }),
    }),
  );
  expect(res.status).toBe(200);
  await res.text();
  return res;
}

const traces = () => credentials.map((c) => splitTrace(c));
const inbound = () => lines.filter((l) => l.includes(" /api/mcp "));

describe("continueTrace", () => {
  it("keeps a valid trace id and starts a child span", () => {
    const t = continueTrace(VALID);
    expect(t.traceId).toBe(INCOMING);
    expect(t.parentSpanId).toBe("00f067aa0ba902b7");
    expect(t.spanId).toMatch(/^[0-9a-f]{16}$/);
    expect(t.spanId).not.toBe("00f067aa0ba902b7");
    expect(t.traceparent).toBe(`00-${INCOMING}-${t.spanId}-01`);
    // A later version's extra fields are allowed; version 00's are not.
    expect(continueTrace(`01-${INCOMING}-00f067aa0ba902b7-01-extra`).traceId).toBe(INCOMING);
  });

  it("starts a new trace when the header is absent or malformed", () => {
    for (const bad of [
      undefined,
      null,
      "",
      "garbage",
      `ff-${INCOMING}-00f067aa0ba902b7-01`,
      `00-${"0".repeat(32)}-00f067aa0ba902b7-01`,
      `00-${INCOMING}-${"0".repeat(16)}-01`,
      `00-${INCOMING.toUpperCase()}-00f067aa0ba902b7-01`,
      `00-${INCOMING}-00f067aa0ba902b7-01-extra`,
      `00-${INCOMING.slice(1)}-00f067aa0ba902b7-01`,
    ]) {
      const t = continueTrace(bad);
      expect([bad, t.traceId]).not.toEqual([bad, INCOMING]);
      expect(t.traceId).toMatch(/^[0-9a-f]{32}$/);
      expect(t.parentSpanId).toBeUndefined();
    }
  });

  it("rides a credential and comes off it whole", () => {
    expect(splitTrace(withTrace("cua_key", INCOMING))).toEqual({
      credential: "cua_key",
      traceId: INCOMING,
    });
    expect(splitTrace("cua_key")).toEqual({ credential: "cua_key" });
    // Not a trace id: the credential is left as sent, so it fails to match.
    expect(splitTrace("cua_key trace=nope")).toEqual({ credential: "cua_key trace=nope" });
    expect(withTrace("cua_key", "nope")).toBe("cua_key");
  });
});

describe("/api/mcp continues the caller's trace", () => {
  it("an Admetos agent's call: the incoming trace reaches the gate and every credential, and is logged", async () => {
    await call("admetos-agent", VALID);
    expect(gateTraces).toEqual([INCOMING]);
    expect(traces().length).toBeGreaterThanOrEqual(2); // the auth step and the tool
    for (const t of traces()) {
      expect(t).toEqual({ credential: "admetos-agent", traceId: INCOMING });
    }
    expect(inbound()).toEqual([`admetos: POST /api/mcp trace=${INCOMING} -> 200`]);
  });

  it("a person's call carries it the same way", async () => {
    await call("admetos-person", VALID);
    expect(traces().length).toBeGreaterThanOrEqual(2);
    for (const t of traces()) {
      expect(t).toEqual({ credential: "admetos-person", traceId: INCOMING });
    }
    expect(inbound()).toEqual([`admetos: POST /api/mcp trace=${INCOMING} -> 200`]);
  });

  it("without a valid traceparent, one new trace covers the whole request", async () => {
    for (const header of [undefined, "00-not-a-trace"]) {
      gateTraces.length = 0;
      credentials.length = 0;
      lines = [];
      await call("admetos-agent", header);
      const [traceId] = gateTraces;
      expect(traceId).toMatch(/^[0-9a-f]{32}$/);
      expect(traceId).not.toBe(INCOMING);
      expect(new Set(traces().map((t) => t.traceId))).toEqual(new Set([traceId]));
      expect(inbound()).toEqual([`admetos: POST /api/mcp trace=${traceId} -> 200`]);
    }
  });

  it("an Operate key's call carries the trace too, without an Admetos log line", async () => {
    await call("cua_test", VALID);
    for (const t of traces()) {
      expect(t).toEqual({ credential: "cua_test", traceId: INCOMING });
    }
    expect(inbound()).toEqual([]);
  });
});

// The Admetos MCP gateway names the policy receipt it let a call through
// under in `admetos-receipt-id`. Operate keeps it only on an Admetos agent's
// call and only in the contract's shape, carries it inside the trace, and
// never reads it to decide access (the credential hashes the same with or
// without it; tests/admetos-claims.test.ts follows it onto claim.made).
describe("the gateway's policy receipt", () => {
  const RECEIPT = "pdr_01JEXAMPLE.receipt:7";
  const receipts = () => traces().map((t) => splitReceipt(t.credential));

  it("rides inside the trace and comes off whole", () => {
    const carried = withTrace(withReceipt("cua_key", RECEIPT), INCOMING);
    const { credential, traceId } = splitTrace(carried);
    expect(traceId).toBe(INCOMING);
    expect(splitReceipt(credential)).toEqual({ credential: "cua_key", receiptId: RECEIPT });
    expect(splitReceipt("cua_key")).toEqual({ credential: "cua_key" });
    for (const bad of ["", "pdr 1", "pdr/1", "x".repeat(101), "pdr\n1"]) {
      expect(withReceipt("cua_key", bad)).toBe("cua_key");
      expect(splitReceipt(`cua_key receipt=${bad}`)).toEqual({ credential: `cua_key receipt=${bad}` });
    }
    expect(withReceipt("cua_key", null)).toBe("cua_key");
  });

  it("reaches every credential of an Admetos agent's call", async () => {
    await call("admetos-agent", VALID, { [RECEIPT_ID_HEADER]: RECEIPT });
    expect(receipts().length).toBeGreaterThanOrEqual(2);
    for (const r of receipts()) expect(r).toEqual({ credential: "admetos-agent", receiptId: RECEIPT });
  });

  it("is dropped in any other shape", async () => {
    await call("admetos-agent", VALID, { [RECEIPT_ID_HEADER]: "pdr/not;a receipt" });
    expect(receipts().length).toBeGreaterThanOrEqual(2);
    for (const r of receipts()) expect(r).toEqual({ credential: "admetos-agent" });
  });

  it("is never kept for a caller the gateway did not send", async () => {
    for (const bearer of ["cua_test", "admetos-person"]) {
      credentials.length = 0;
      await call(bearer, VALID, { [RECEIPT_ID_HEADER]: RECEIPT });
      expect(receipts().length).toBeGreaterThanOrEqual(2);
      for (const r of receipts()) expect(r).toEqual({ credential: bearer });
    }
  });
});
