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

it("separates a review deadline from evidence expiry without changing dispatch", () => {
  const props = {
    coverage: { horizonHours: 24, limit: 1000, truncated: false },
    remaining: 1,
    allocation: null,
    agents: [],
  };
  const { rerender } = render(<StaffingAdvice {...props} />);
  fireEvent.click(screen.getByText("Check a review window"));
  const set = (label: string, value: string) =>
    fireEvent.change(screen.getByLabelText(label), { target: { value } });
  const result = () => screen.getByRole("status").textContent;
  expect(result()).toMatch(/Enter/);
  set("Confirmed at", "2");
  set("Finish by", "6");
  set("Evidence expires", "4");
  set("Busy from", "2");
  set("Free again", "4");
  expect(result()).toMatch(
    /first free tick is 4.*evidence expires at 4.*through tick 4/i,
  );
  set("Evidence expires", "5");
  expect(result()).toMatch(/Latest start is tick 4/);
  set("Finish by", "4");
  expect(result()).toMatch(/deadline.*finish by 5/i);
  set("Evidence expires", "4");
  expect(result()).toMatch(/both/i);
  set("Busy from", "");
  expect(result()).toMatch(/Enter/);
  rerender(
    <StaffingAdvice
      {...props}
      coverage={{ ...props.coverage, truncated: true }}
    />,
  );
  expect(screen.queryByText("Check a review window")).toBeNull();
});
