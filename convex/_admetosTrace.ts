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
