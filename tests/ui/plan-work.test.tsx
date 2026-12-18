import {
  render,
  screen,
  fireEvent,
  cleanup,
  waitFor,
} from "@testing-library/react";
import { it, expect, vi, afterEach, beforeEach } from "vitest";
import { PlanWork } from "@/components/dashboard/plan-work";
import type { Id } from "@convex/_generated/dataModel";
const mock = vi.hoisted(() => ({
  editor: vi.fn(),
  query: vi.fn(),
  mutate: vi.fn(),
  online: true,
}));
vi.mock("convex/react", () => ({
  useQuery: mock.editor,
  useMutation: () => mock.mutate,
  useConvex: () => ({ query: mock.query }),
  useConvexConnectionState: () => ({ isWebSocketConnected: mock.online }),
}));
const listId = "list" as Id<"lists">;
const source = { kind: "task" as const, id: "task" as Id<"tasks"> };
const data = {
  title: "Export",
  objective: "Export balances",
  actor: "me",
  creator: "me",
  revision: 0,
  id: null,
  terms: null,
  enabled: true,
  canEdit: true,
  canAssign: true,
  tasks: [
    { id: "task", assignees: ["worker"], dueDate: null, title: "Export" },
  ],
  people: [
    { id: "me", name: "You" },
    { id: "worker", name: "Assignee" },
    { id: "peer", name: "Peer" },
  ],
};
const impact = {
  previewId: "decision",
  canSave: true,
  permitted: true,
  enabled: true,
  changed: true,
  lateTasks: 1,
  heldTasks: 0,
  acceptance: "pending",
  missingReviewers: 0,
  impact: [{ id: "first", criterion: "All rows", change: "new" }],
};
const button = (name: string) => screen.getByRole("button", { name });
function fill(label: string, value: string) {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
}
function open() {
  const view = render(<PlanWork source={source} />);
  fireEvent.click(button("Plan commitment"));
  return view;
}
function prepare() {
  fill("Acceptance criterion", "All rows");
  fill("Required evidence", "Receipt");
}
beforeEach(() => {
  mock.online = true;
  mock.editor.mockReturnValue(data);
  mock.query.mockResolvedValue(impact);
  mock.mutate.mockResolvedValue({ revision: 1 });
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});
it("leaves the ordinary task path independent of commitment reads", async () => {
  render(<PlanWork listId={listId} tasks={[]} />);
  mock.mutate.mockResolvedValue("task");
  fireEvent.click(button("Plan work"));
  fill("New task", "  Export  ");
  fireEvent.click(button("Create task"));
  expect(await screen.findByText(/Task created/)).toBeTruthy();
  expect(mock.mutate).toHaveBeenCalledWith({ listId, title: "Export" });
  expect(mock.editor).not.toHaveBeenCalled();
  fireEvent.click(button("Plan commitment"));
  expect(mock.editor).toHaveBeenCalledWith(expect.anything(), { source });
});
it("previews without a reviewer and never saves a blocked draft", async () => {
  mock.query.mockResolvedValue({
    ...impact,
    canSave: false,
    missingReviewers: 1,
  });
  open();
  prepare();
  fireEvent.click(button("Preview impact"));
  expect(
    await screen.findByText(/Choose an independent reviewer/),
  ).toBeTruthy();
  expect((button("Save commitment") as HTMLButtonElement).disabled).toBe(true);
  expect(mock.mutate).not.toHaveBeenCalled();
  fireEvent.click(button("Edit draft"));
  expect(screen.getByDisplayValue("Receipt")).toBeTruthy();
  expect(screen.queryByText(/Impact preview/)).toBeNull();
});
it("excludes assignees and creator and saves only the reviewed terms", async () => {
  open();
  prepare();
  const reviewers = screen.getByLabelText(
    "Independent reviewer",
  ) as HTMLSelectElement;
  expect(Array.from(reviewers.options, (o) => o.value)).toEqual(["", "peer"]);
  fill("Independent reviewer", "peer");
  fill("Budget · USD", "12.34");
  fireEvent.click(button("Preview impact"));
  await screen.findByText(/Impact preview/);
  expect(document.activeElement?.textContent).toContain("Impact preview");
  const draft = mock.query.mock.calls[0][1].terms;
  expect(draft.budget.minor).toBe(1234);
  expect(mock.mutate).not.toHaveBeenCalled();
  fireEvent.click(button("Save commitment"));
  await screen.findByText(/Commitment saved/);
  expect(mock.mutate).toHaveBeenCalledWith({
    source,
    terms: draft,
    requestId: expect.any(String),
    previewId: "decision",
  });
});
it("stops on a newer revision or revoked access", () => {
  const view = open();
  prepare();
  mock.editor.mockReturnValue({ ...data, revision: 1 });
  view.rerender(<PlanWork source={source} />);
  expect(screen.getByRole("alert").textContent).toContain("changed");
  mock.editor.mockReturnValue(null);
  view.rerender(<PlanWork source={source} />);
  expect(screen.queryByDisplayValue("All rows")).toBeNull();
  expect(screen.getByText(/Work unavailable/)).toBeTruthy();
});
it("explains partial and offline states and recovers from a failed preview", async () => {
  mock.online = false;
  mock.editor.mockReturnValue({ ...data, partial: true });
  const view = open();
  prepare();
  expect(screen.getByText(/limited selection/)).toBeTruthy();
  expect((button("Preview impact") as HTMLButtonElement).disabled).toBe(true);
  mock.online = true;
  mock.query.mockRejectedValueOnce(new Error("expired"));
  view.rerender(<PlanWork source={source} />);
  fireEvent.click(button("Preview impact"));
  await screen.findByText(/Preview unavailable/);
  fireEvent.click(button("Preview impact"));
  await screen.findByText(/Impact preview/);
  expect(mock.mutate).not.toHaveBeenCalled();
});
it("requires a reason for amendments and reuses the request after a lost acknowledgment", async () => {
  mock.editor.mockReturnValue({ ...data, revision: 2, id: "existing" });
  mock.mutate
    .mockRejectedValueOnce(new Error("timeout"))
    .mockResolvedValue({ revision: 3 });
  open();
  prepare();
  fill("Independent reviewer", "peer");
  fireEvent.click(button("Preview impact"));
  await screen.findByText(/Impact preview/);
  expect((button("Save commitment") as HTMLButtonElement).disabled).toBe(true);
  fill("Reason for change", "Record corrected");
  fireEvent.click(button("Save commitment"));
  await screen.findByText(/Save could not be confirmed/);
  fireEvent.click(button("Save commitment"));
  await screen.findByText(/Commitment saved/);
  expect(mock.mutate.mock.calls[0][0]).toMatchObject({
    id: "existing",
    revision: 2,
    reason: "Record corrected",
  });
  expect(mock.mutate.mock.calls[1]).toEqual(mock.mutate.mock.calls[0]);
});
