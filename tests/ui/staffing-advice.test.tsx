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

it("shows when every pair fits but a third review needs another slot", () => {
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
  const result = () => screen.getByRole("status").textContent;
  for (const [k, v] of Object.entries({
    "Confirmed at": "0",
    "Finish by": "1",
    "Evidence expires": "1",
    "Busy from": "0",
    "Free again": "0",
    "Second confirmed at": "0",
    "Second finish by": "1",
    "Second evidence expires": "1",
    "B busy from": "0",
    "B free again": "0",
  }))
    set(k, v);
  expect(result()).toMatch(/B at 0/);
  fireEvent.click(screen.getByLabelText("Include a third review"));
  expect(result()).toMatch(/unknown/i);
  set("Third eligible reviewer", "A");
  set("Third confirmed at", "0");
  set("Third finish by", "1");
  set("Third evidence expires", "2");
  expect(result()).toMatch(/2 eligible slots.*Review 3.*finish by 2/);
  set("Third finish by", "2");
  expect(result()).toMatch(/Review 3: A at 1/);
  set("Third evidence expires", "1");
  expect(result()).toMatch(/Review 3.*renew evidence through tick 1/);
  set("Third eligible reviewer", "B");
  set("Third evidence expires", "2");
  set("First eligible reviewer", "A");
  set("Second eligible reviewer", "A");
  expect(result()).toMatch(/Reviews 1 and 2 share only A at 0/);
  expect(result()).toContain(
    "With approval, use B for review 1 (approve by tick 0) or B for review 2 (approve by tick 0) to keep current deadlines and evidence windows.",
  );
  const approval = /Approval tick for reviewer B/;
  const changeApproval = (value: string) =>
    fireEvent.change(screen.getByLabelText(approval), { target: { value } });
  set("Approval tick for reviewer A", "3");
  expect(result()).toContain("B for review 1 (approve by tick 0)");
  changeApproval("1");
  expect(result()).not.toContain("With approval");
  expect(result()).toContain("Approval at tick 1 is too late");
  changeApproval("");
  expect(result()).toContain("Transfer options unknown");
  changeApproval("1");
  set("Third finish by", "1");
  set("Busy from", "1");
  set("Free again", "2");
  set("Second finish by", "2");
  set("Second evidence expires", "2");
  expect(result()).toContain(
    "With approval, use B for review 2 (approve by tick 1)",
  );
  expect(result()).not.toContain("B for review 1");
  set("Second finish by", "1");
  set("Second evidence expires", "1");
  set("Busy from", "0");
  set("Free again", "0");
  changeApproval("0");
  expect(result()).not.toContain("With approval");
  set("Third finish by", "2");
  set("First eligible reviewer", "Either");
  expect(result()).toMatch(
    /Review 1: B at 0.*Review 2: A at 0.*Review 3: B at 1/,
  );
  fireEvent.click(screen.getByLabelText("Include a third review"));
  expect(result()).toMatch(/B at 0/);
  expect(result()).not.toMatch(/Review 3/);
});

it("explains a split window and keeps the duration when comparing", () => {
  render(
    <StaffingAdvice
      coverage={{ horizonHours: 24, limit: 1000, truncated: false }}
      remaining={1}
      agents={[]}
      allocation={null}
    />,
  );
  fireEvent.click(screen.getByText("Check a review window"));
  const set = (label: string, value: string) =>
    fireEvent.change(screen.getByLabelText(label), { target: { value } });
  for (const [field, value] of Object.entries({
    "Confirmed at": "0",
    "Busy from": "1",
    "Free again": "2",
    "Finish by": "3",
    "Evidence expires": "4",
  }))
    set(field, value);
  const result = () => screen.getByRole("status").textContent;
  expect(result()).toContain("Latest start is tick 2");
  const toggle = screen.getByText("Require two consecutive ticks");
  fireEvent.click(toggle);
  expect(result()).toMatch(
    /first consecutive pair starts at tick 2.*finish by 4/i,
  );

  set("Finish by", "4");
  expect(result()).toMatch(/Latest start is tick 2.*Finish by tick 4/);
  set("Evidence expires", "3");
  expect(result()).toContain("valid through tick 3");
  set("Evidence expires", "4");
  fireEvent.click(screen.getByLabelText("Compare two reviews"));
  expect(screen.getByLabelText("Include a third review")).toBeTruthy();
  for (const [field, value] of Object.entries({
    "First eligible reviewer": "A",
    "Second eligible reviewer": "A",
    "Second confirmed at": "0",
    "Second finish by": "4",
    "Second evidence expires": "4",
    "B busy from": "0",
    "B free again": "0",
  }))
    set(field, value);
  expect(result()).toContain(
    "Review 1: A at 2, finish by 4. Review 2: A at 0.",
  );
  fireEvent.click(
    screen.getByLabelText("Review 2 requires two consecutive ticks"),
  );
  expect(result()).toMatch(/intervals overlap.*approve by tick 2/);
  set("Approval tick for reviewer B", "3");
  expect(result()).toMatch(/too late/);

  fireEvent.click(
    screen.getByLabelText("Review 2 requires two consecutive ticks"),
  );
  set("Second finish by", "1");
  fireEvent.click(screen.getByLabelText("Include a third review"));
  set("Third eligible reviewer", "A");
  set("Third confirmed at", "0");
  set("Third finish by", "5");
  set("Third evidence expires", "5");
  expect(result()).toContain(
    "Review 1: A at 2, finish by 4. Review 2: A at 0. Review 3: A at 4.",
  );
  set("Third finish by", "4");
  expect(result()).toMatch(/cannot fit all three/i);
  set("Third finish by", "5");
  fireEvent.click(
    screen.getByLabelText("Review 3 requires two consecutive ticks"),
  );
  expect(result()).toMatch(/Reviews 1 and 3 fit alone.*intervals overlap/);
  set("Third finish by", "6");
  set("Third evidence expires", "6");
  expect(result()).toContain("Review 3: A at 4, finish by 6.");
  fireEvent.click(screen.getByLabelText("Add another absence for A"));
  expect(result()).toMatch(/unknown/i);
  set("A additional busy from", "3");
  set("A additional free again", "4");
  expect(result()).toMatch(/Review 1 has no eligible slot/);
  fireEvent.click(screen.getByLabelText("Add another absence for A"));
  expect(result()).toContain("Review 3: A at 4, finish by 6.");
});

it("retires a pinned fit on calendar edits and recomputes the minimum extension", () => {
  render(
    <StaffingAdvice
      coverage={{ horizonHours: 24, limit: 1000, truncated: false }}
      remaining={1}
      allocation={null}
      agents={[]}
    />,
  );
  const click = (name: string) => fireEvent.click(screen.getByText(name));
  click("Check a review window");
  click("Compare two reviews");
  fireEvent.click(
    screen.getByLabelText("Review 1 requires two consecutive ticks"),
  );
  fireEvent.click(screen.getByLabelText("Add another absence for A"));
  const set = (label: string, value: string) =>
    fireEvent.change(screen.getByLabelText(label), { target: { value } });
  for (const [label, value] of Object.entries({
    "Confirmed at": "0",
    "Finish by": "4",
    "Evidence expires": "5",
    "Busy from": "0",
    "Free again": "1",
    "A additional busy from": "1",
    "A additional free again": "2",
    "First eligible reviewer": "A",
    "Second confirmed at": "0",
    "Second finish by": "1",
    "Second evidence expires": "1",
    "B busy from": "0",
    "B free again": "0",
    "Second eligible reviewer": "B",
  }))
    set(label, value);
  const result = () => screen.getByRole("status").textContent;
  expect(result()).toMatch(/Review 1: A at 2, finish by 4/);
  click("Pin proposal");
  expect(result()).toMatch(/Proposal pinned/);
  set("A additional free again", "");
  expect(result()).toMatch(/Proposal expired.*unknown/i);
  set("A additional busy from", "2");
  set("A additional free again", "3");
  expect(result()).toMatch(
    /Proposal expired.*With approval.*Review 1: request time to finish by 5 \(1 more tick\)/,
  );
  expect(result()).not.toContain("A at 2");
  expect(screen.queryByText("Pin proposal")).toBeNull();
  set("Finish by", "5");
  expect(result()).toMatch(/Proposal expired.*Review 1: A at 3, finish by 5/);
  click("Pin proposal");
  expect(result()).toMatch(/Proposal pinned/);
  set("B busy from", "1");
  set("B free again", "2");
  expect(result()).toMatch(/Proposal expired.*A at 3/);
});
