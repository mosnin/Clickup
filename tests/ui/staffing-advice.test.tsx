import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { StaffingAdvice } from "@/components/dashboard/staffing-advice";

afterEach(cleanup);

it("replaces open staffing advice and capacity with a warning when history clips", () => {
  const props = {
    remaining: 4,
    allocation: {
      matched: 2,
      ordered: 1,
      pairs: [
        { taskRef: "Review", agentId: "a" },
        { taskRef: "Write", agentId: "b" },
      ],
    },
    agents: [
      { agentId: "a", name: "Ada" },
      { agentId: "b", name: "Ben" },
    ],
  };
  const full = { horizonHours: 24, limit: 1000, truncated: false };
  const { rerender } = render(<StaffingAdvice {...props} coverage={full} />);
  fireEvent.click(screen.getByText(/Compare staffing/));
  expect(screen.getByText(/Review · Ada/).closest("details")?.open).toBe(true);
  expect(screen.getByText(/4 policy capacity/)).toBeTruthy();
  rerender(
    <StaffingAdvice {...props} coverage={{ ...full, truncated: true }} />,
  );
  expect(screen.getByRole("status").textContent).toMatch(
    /1000 waves in the last 24 hours/,
  );
  expect(
    screen.queryByText(/policy capacity|Compare staffing|Review · Ada/),
  ).toBeNull();
  rerender(<StaffingAdvice {...props} />);
  expect(screen.getByRole("status").textContent).toMatch(/history unavailable/);
  expect(screen.queryByText(/policy capacity|Compare staffing/)).toBeNull();
});
