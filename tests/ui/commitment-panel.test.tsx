import { render, screen } from "@testing-library/react";
import { it, expect, vi } from "vitest";
import { CommitmentPanel } from "@/components/dashboard/commitment-panel";
import type { Id } from "@convex/_generated/dataModel";
const query = vi.hoisted(() => vi.fn());
vi.mock("convex/react", () => ({ useQuery: query }));
const source = { kind: "task" as const, id: "t" as Id<"tasks"> };
it("adds nothing to an ordinary task", () => {
  query.mockReturnValue(null);
  expect(
    render(<CommitmentPanel source={source} />).container.childElementCount,
  ).toBe(0);
});
it("keeps a successful attempt, disputed proof and pending outcome distinct", () => {
  query.mockReturnValue({
    more: false,
    records: [
      {
        id: "c",
        revision: 3,
        objective: "Export audit",
        timeZone: "UTC",
        deadline: 2000000000000,
        verification: "disputed",
        acceptance: "stale",
        outcome: "pending",
        requirements: [
          {
            id: "r",
            criterion: "CSV integrity",
            subjectRevision: "v2",
            evidence: "Review",
            delivery: "acknowledged",
            attempt: "succeeded",
            generation: 2,
            verification: "disputed",
            blocker: "receipt pending",
          },
        ],
      },
    ],
  });
  const view = render(<CommitmentPanel source={source} />);
  const button = view.container.querySelector("summary")!;
  expect(button.textContent).toContain("Verification · Disputed");
  expect(button.textContent).toContain("Acceptance · Review needed");
  expect(button.textContent).toContain("Outcome · Pending");
  button.click();
  expect(screen.getByText("Acknowledged")).toBeTruthy();
  expect(screen.getByText("Attempt 2")).toBeTruthy();
  expect(screen.getByText("Succeeded")).toBeTruthy();
  expect(screen.getByText("Blocked · Receipt pending")).toBeTruthy();
});
