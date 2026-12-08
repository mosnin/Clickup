import { isTraceId } from "./_admetosBus";

// The trace a request from Admetos started, carried into the work it causes.
//
// A delivery to /admetos/events, or a call to /api/mcp, continues the
// caller's W3C trace (continueTrace in _admetosBus.ts). Whatever that request
// makes Operate send to Admetos (above all the event a reaction publishes)
// goes out on the same trace, so one id finds both sides of a chain in
// Admetos's logs and in Operate's.
//
// Inside Convex the trace id lives in memory for one mutation, keyed by that
// mutation's own `ctx.db` (the same shape as _admetosAgentProof.ts), and
// emitEvent copies it onto the scheduled publish's arguments. It gets here
// one of two ways: the inbound bus route passes it to its mutation as an
// argument; the MCP route cannot add an argument to a hundred agent
// functions, so it appends it to the credential every one of them already
// takes (`<credential> trace=<id>`), and requireAgentByKey and
// requirePersonByToken take it off before hashing. A credential never holds
// a space, so the suffix cannot be confused with one.

const SUFFIX = " trace=";

/** The credential an MCP tool hands Convex, carrying the request's trace. */
export function withTrace(credential: string, traceId: string): string {
  return isTraceId(traceId) ? `${credential}${SUFFIX}${traceId}` : credential;
}

/**
 * Separate a credential from the trace appended to it. A suffix that is not
 * a valid trace id is left in place, so the credential fails to match
 * rather than being cut somewhere a caller chose.
 */
export function splitTrace(value: string): {
  credential: string;
  traceId?: string;
} {
  const at = value.lastIndexOf(SUFFIX);
  if (at < 0) return { credential: value };
  const traceId = value.slice(at + SUFFIX.length);
  if (!isTraceId(traceId)) return { credential: value };
  return { credential: value.slice(0, at), traceId };
}

const traces = new WeakMap<object, string>();

/** Record the trace this mutation runs on. Queries have nothing to carry. */
export function noteTrace(db: object, traceId: string | undefined): void {
  if (traceId && isTraceId(traceId) && "patch" in db) traces.set(db, traceId);
}

/** The trace this mutation runs on, if a request from Admetos started it. */
export function traceFor(db: object): string | undefined {
  return traces.get(db);
}

// The policy receipt a call through the Admetos MCP gateway was let through
// under (ADR 0026, the `admetos-receipt-id` request header), carried the same
// way as the trace: the MCP route appends it to the credential, inside the
// trace (`<credential> receipt=<id> trace=<id>`), and requireAgentByKey takes
// it off before hashing and keeps it in memory for that one mutation, so a
// claim the call makes can name the decision that allowed it. It is a
// reference for audit, never a credential: nothing reads it to decide what a
// caller may do, and a header in any other shape is dropped.

const RECEIPT = " receipt=";

/** The request header the Admetos MCP gateway names its policy receipt in. */
export const RECEIPT_ID_HEADER = "admetos-receipt-id";

/** The shape of a receipt id the contract allows (ReceiptId, @admetos/contracts). */
export function isReceiptId(value: string | null | undefined): value is string {
  return typeof value === "string" && /^[A-Za-z0-9._~:-]{1,100}$/.test(value);
}

/** The credential carrying the receipt; unchanged when there is none to carry. */
export function withReceipt(credential: string, receiptId: string | null | undefined): string {
  return isReceiptId(receiptId) ? `${credential}${RECEIPT}${receiptId}` : credential;
}

/** Separate a credential from its receipt, after splitTrace. */
export function splitReceipt(value: string): {
  credential: string;
  receiptId?: string;
} {
  const at = value.lastIndexOf(RECEIPT);
  if (at < 0) return { credential: value };
  const receiptId = value.slice(at + RECEIPT.length);
  if (!isReceiptId(receiptId)) return { credential: value };
  return { credential: value.slice(0, at), receiptId };
}

const receipts = new WeakMap<object, string>();

/** Record the receipt this mutation's call was allowed under. */
export function noteReceipt(db: object, receiptId: string | undefined): void {
  if (isReceiptId(receiptId) && "patch" in db) receipts.set(db, receiptId);
}

/** The policy receipt this mutation's call was allowed under, if any. */
export function receiptFor(db: object): string | undefined {
  return receipts.get(db);
}
