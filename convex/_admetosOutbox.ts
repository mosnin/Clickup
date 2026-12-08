// Operate's outbox to the Admetos event bus (Admetos ADR 0060). Pure: no
// Convex context, so every decision the drain makes is testable offline.
// convex/events.ts writes a row; convex/admetosBus.ts stores, claims and
// settles rows and makes the calls.
//
// The rules are the platform's delivery contract (`@admetos/contracts`
// delivery.ts), copied because the platform packages are not installable
// here. tests/admetos-delivery.test.ts compares this copy with the vendored
// conformance kit's and runs the kit's delivery rules against the real
// publish path, so a drift fails `npm test`.
//
// A row is written in the mutation that made the change, so the event
// commits with it. The mutation also schedules the first attempt, which
// holds the row under a lease from the start (`FIRST_ATTEMPT_CLAIM`), so the
// cron drain does not race it for the agent's proof. A first attempt that
// crashes leaves the lease to lapse; the drain (every minute) then takes the
// row, as it takes every retry that has come due. A row ends sent, or as a
// dead letter an operator lists and redrives.

/** How one publish attempt came to an end, as the drain sees it. */
export type PublishVerdict = "published" | "retry" | "dead";

/** `DEFAULT_DELIVERY_POLICY` in @admetos/contracts. */
export const DELIVERY_POLICY = Object.freeze({
  maxAttempts: 8,
  baseDelayMs: 30_000,
  maxDelayMs: 60 * 60_000,
  leaseMs: 11 * 60_000,
  callTimeoutMs: 10_000,
});

/** How many rows one drain works through. Each costs at most two ten-second calls, well inside the lease. */
export const DRAIN_LIMIT = 20;
/** Sent rows are kept a week (to explain a recent duplicate), dead letters thirty days. */
export const SENT_RETENTION_MS = 7 * 24 * 60 * 60_000;
export const DEAD_RETENTION_MS = 30 * 24 * 60 * 60_000;
/** The claim a new row is written under: the attempt the mutation schedules holds it. */
export const FIRST_ATTEMPT_CLAIM = "first";

/**
 * How the drain reads the bus's answer to `POST /v1/events` (`status` null
 * for a network failure). 2xx is published; 400, 403, 404, 422 and the 429
 * `unlinked_budget` are final; a timeout, 401, 408, 409, 425, any other 429
 * and every 5xx are worth another attempt.
 */
export function publishVerdict(status: number | null, body?: unknown): PublishVerdict {
  if (status === null) return "retry";
  if (status >= 200 && status < 300) return "published";
  const code = body && typeof body === "object" ? (body as { code?: unknown }).code : undefined;
  if (status === 429) return code === "unlinked_budget" ? "dead" : "retry";
  if (status === 401 || status === 408 || status === 409 || status === 425 || status >= 500) return "retry";
  return "dead";
}

/** The wait after `attempts` failed attempts: 30 seconds, doubling, capped at an hour. */
export function retryDelayMs(attempts: number): number {
  const n = Math.max(1, Math.floor(attempts));
  return Math.min(DELIVERY_POLICY.baseDelayMs * 2 ** (n - 1), DELIVERY_POLICY.maxDelayMs);
}

export type OutboxStatus = "pending" | "sent" | "dead";

export type DeliveryState = {
  status: OutboxStatus;
  attempts: number;
  /** When a pending row is next due; while claimed, when its lease ends. */
  nextAttemptAt: number;
  claimId?: string;
  lastError?: string;
  sentAt?: number;
  deadAt?: number;
  redrivenAt?: number;
};

export function newDelivery(now: number): DeliveryState {
  return { status: "pending", attempts: 0, nextAttemptAt: now };
}

export function isDue(row: Pick<DeliveryState, "status" | "nextAttemptAt">, now: number): boolean {
  return row.status === "pending" && row.nextAttemptAt <= now;
}

/** Claim a due row under a lease; null when it is not due. */
export function claimDelivery(row: DeliveryState, now: number, claimId: string): DeliveryState | null {
  if (!isDue(row, now)) return null;
  return { ...row, claimId, nextAttemptAt: now + DELIVERY_POLICY.leaseMs };
}

/** Record one attempt; null when `claimId` no longer holds the row. */
export function settleDelivery(
  row: DeliveryState,
  claimId: string | undefined,
  verdict: PublishVerdict,
  now: number,
  error?: string,
): DeliveryState | null {
  if (row.status !== "pending" || row.claimId !== claimId) return null;
  const attempts = row.attempts + 1;
  const base = { ...row, attempts, claimId: undefined };
  if (verdict === "published") return { ...base, status: "sent", sentAt: now, lastError: undefined };
  const lastError = (error ?? verdict).slice(0, 500);
  if (verdict === "dead" || attempts >= DELIVERY_POLICY.maxAttempts) {
    return { ...base, status: "dead", deadAt: now, lastError };
  }
  return { ...base, status: "pending", nextAttemptAt: now + retryDelayMs(attempts), lastError };
}

/** Put a dead letter back: pending, due now, a fresh set of attempts. Null for anything else. */
export function redriveDelivery(row: DeliveryState, now: number): DeliveryState | null {
  if (row.status !== "dead") return null;
  return { ...row, status: "pending", attempts: 0, nextAttemptAt: now, claimId: undefined, deadAt: undefined, redrivenAt: now };
}

/** A fresh claim id for one drain. */
export function claimToken(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, "0")).join("");
}
