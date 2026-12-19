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

it("does not promise the same reviewer twice when the backup is busy", () => {
  render(
    <StaffingAdvice
      coverage={{ horizonHours: 24, limit: 1000, truncated: false }}
      remaining={1}
      allocation={null}
      agents={[]}
    />,
  );
  fireEvent.click(screen.getByText("Check a review window"));
  fireEvent.click(screen.getByLabelText("Compare two reviews"));
  const set = (label: string, value: string) =>
    fireEvent.change(screen.getByLabelText(label), { target: { value } });
  for (const [k, v] of Object.entries({
    "Confirmed at": "0",
    "Finish by": "1",
    "Evidence expires": "2",
    "Busy from": "0",
    "Free again": "0",
    "Second confirmed at": "0",
    "Second finish by": "1",
    "Second evidence expires": "1",
    "B busy from": "0",
    "B free again": "1",
  }))
    set(k, v);
  expect(screen.getByRole("status").textContent).toMatch(
    /Review 1.*finish by 2/i,
  );
  set("B free again", "0");
  expect(screen.getByRole("status").textContent).toMatch(
    /Review 1.*A at 0.*Review 2.*B at 0/,
  );
  set("Second eligible reviewer", "A");
  set("First eligible reviewer", "A");
  expect(screen.getByRole("status").textContent).toMatch(/finish by 2/i);
  set("Finish by", "");
  expect(screen.getByRole("status").textContent).toMatch(/unknown/i);
});
