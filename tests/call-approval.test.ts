import { describe, expect, it } from "vitest";
import {
  CALL_APPROVAL_STATUSES,
  awaitingApproval,
  mergeCallApproval,
  type CallApprovalStatus,
} from "../src/lib/call-approval";

// A held call's record on its task (Admetos ADR 0026). The bus does not
// promise order, so the record must land in the same place whatever order
// Govern's decided and executed events arrive in, and however often.

function fold(steps: CallApprovalStatus[]): CallApprovalStatus | undefined {
  return steps.reduce<CallApprovalStatus | undefined>(
    (acc, s) => mergeCallApproval(acc, s),
    undefined,
  );
}

function permutations<T>(xs: T[]): T[][] {
  if (xs.length <= 1) return [xs];
  return xs.flatMap((x, i) =>
    permutations([...xs.slice(0, i), ...xs.slice(i + 1)]).map((p) => [x, ...p]),
  );
}

describe("mergeCallApproval", () => {
  it("converges on the run's outcome whatever order the events arrive in", () => {
    for (const outcome of ["executed", "failed", "refused"] as const) {
      for (const order of permutations<CallApprovalStatus>(["approved", outcome, "approved"])) {
        expect(fold(order)).toBe(outcome);
      }
    }
  });

  it("is idempotent for every status", () => {
    for (const s of CALL_APPROVAL_STATUSES) {
      expect(mergeCallApproval(s, s)).toBe(s);
    }
  });

  it("never walks an ended call back to approved", () => {
    expect(fold(["denied", "approved"])).toBe("denied");
    expect(fold(["expired", "approved"])).toBe("expired");
  });
});

describe("awaitingApproval", () => {
  it("waits only on an open gate nobody has decided", () => {
    expect(awaitingApproval({ requiresApproval: true })).toBe(true);
    expect(awaitingApproval({ requiresApproval: true, approvedAt: 1 })).toBe(false);
    expect(awaitingApproval({ requiresApproval: true, callApproval: "expired" })).toBe(false);
    expect(awaitingApproval({})).toBe(false);
  });
});
