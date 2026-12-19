import {
  render,
  screen,
  fireEvent,
  waitFor,
  cleanup,
} from "@testing-library/react";
import { getFunctionName } from "convex/server";
import { beforeEach, afterEach, describe, it, expect, vi } from "vitest";
import {
  addDesk,
  deskPanels,
  useDesk,
  DeskPanel,
  DeskControls,
} from "@/components/dashboard/operations-desk";

const cache = vi.hoisted(() => ({
  online: true,
  query: vi.fn(),
  mutate: vi.fn(),
}));
vi.mock("convex/react", () => ({
  useConvexConnectionState: () => ({ isWebSocketConnected: cache.online }),
  useQuery: (ref: Parameters<typeof getFunctionName>[0], args: unknown) =>
    args === "skip" ? undefined : cache.query(getFunctionName(ref), args),
  useMutation: () => cache.mutate,
}));
const original = ["today", "custom:a", "projects"];
const item = {
  id: "c1",
  revision: 2,
  taskId: "t",
  listId: "l",
  criteria: [{ id: "req", criterion: "Check receipts" }],
  decision: "Resolve",
  objective: "Check the report",
  deadline: 1000000,
  issues: [],
  canAct: true,
};
let spaces: string[], details: Record<string, unknown> | null;
function Desk({ order = addDesk(original) }: { order?: string[] }) {
  const desk = useDesk(order);
  return (
    <>
      <DeskControls desk={desk} />
      {deskPanels
        .filter((p) => order.includes(p.id))
        .map((p) => (
          <DeskPanel key={p.id} id={p.id} desk={desk} />
        ))}
    </>
  );
}
const button = (name: string) => screen.getByRole("button", { name });
function begin() {
  fireEvent.click(button("Inspect work"));
  fireEvent.click(button("Reassign attempt"));
  fireEvent.change(screen.getByLabelText(/Replacement agent/), {
    target: { value: "agent2" },
  });
  fireEvent.change(screen.getByLabelText("Reason"), {
    target: { value: "Shift coverage" },
  });
}
beforeEach(() => {
  spaces = ["one", "two"];
  cache.online = true;
  cache.mutate.mockReset();
  cache.query.mockReset();
  details = {
    token: "attempt1",
    revision: 2,
    criterion: "Check receipts",
    generation: null,
    remaining: ["receipt pending"],
    targets: [{ id: "agent2", name: "Backup" }],
    canRecover: true,
    enabled: true,
    receipts: [],
    history: [],
  };
  cache.query.mockImplementation((ref, args) => {
    switch (ref) {
      case "sidebar:tree":
        return {
          workspaces: [
            {
              name: "Ops",
              spaces: spaces.map((name) => ({ _id: name, name })),
            },
          ],
        };
      case "operations:desk":
        return {
          items: [{ ...item, measureBy: null }],
          next: args.cursor ? null : "cursor1",
        };
      case "operations:capacity":
        return { total: 5, occupied: 2, reserved: 1, available: 2 };
      case "operations:inspect":
        return details;
      default:
        throw Error("Unexpected read " + ref);
    }
  });
});
afterEach(cleanup);
describe("operations desk", () => {
  it("leaves the ordinary layout alone and restores every panel once", () => {
    render(<Desk order={original} />);
    expect(cache.query).not.toHaveBeenCalled();
    const full = addDesk(original);
    expect(addDesk(full)).toEqual(full);
    for (const panel of deskPanels) {
      const repaired = addDesk(full.filter((id) => id !== panel.id));
      expect(new Set(repaired)).toEqual(new Set(full));
      expect(repaired.slice(-3)).toEqual(original);
    }
  });
  it("pins a page to its space until the reader switches and drops inaccessible data", () => {
    const ui = render(<Desk />);
    expect(
      screen.getByRole("link", { name: "Open task" }).getAttribute("href"),
    ).toBe("/dashboard/l/l/t/t");
    fireEvent.click(button("Next"));
    spaces.reverse();
    ui.rerender(<Desk />);
    expect(cache.query).toHaveBeenCalledWith("operations:desk", {
      spaceId: "one",
      cursor: "cursor1",
      minute: 0,
    });
    expect((screen.getByRole("combobox") as HTMLSelectElement).value).toBe(
      "one",
    );
    spaces = ["two"];
    ui.rerender(<Desk />);
    expect(screen.queryByText("Check the report")).toBeNull();
    fireEvent.change(screen.getByRole("combobox"), {
      target: { value: "two" },
    });
    expect(cache.query).toHaveBeenCalledWith("operations:desk", {
      spaceId: "two",
      cursor: null,
      minute: 0,
    });
  });
  it("pauses a prepared action offline and submits it once after reconnect", async () => {
    const ui = render(<Desk />);
    begin();
    cache.online = false;
    ui.rerender(<Desk />);
    const confirm = () => button("Confirm action") as HTMLButtonElement;
    expect(confirm().disabled).toBe(true);
    fireEvent.click(confirm());
    expect(cache.mutate).not.toHaveBeenCalled();
    cache.online = true;
    ui.rerender(<Desk />);
    fireEvent.click(confirm());
    await waitFor(() => expect(cache.mutate).toHaveBeenCalledTimes(1));
    expect(cache.mutate).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "reassign",
        token: "attempt1",
        id: "c1",
        revision: 2,
        criterionId: "req",
        to: "agent2",
        reason: "Shift coverage",
      }),
    );
  });
  it("discards access and never applies the previous draft to a replacement attempt", () => {
    const ui = render(<Desk />);
    begin();
    details = { ...details, token: "attempt2" };
    ui.rerender(<Desk />);
    expect((button("Confirm action") as HTMLButtonElement).disabled).toBe(true);
    details = null;
    ui.rerender(<Desk />);
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.queryByText("receipt pending")).toBeNull();
    expect(cache.mutate).not.toHaveBeenCalled();
  });
});

it("shows the exact provider and disables changes while offline or after a revision change", async () => {
  const link = {
    status: "active",
    revision: 3,
    provider: "govern",
    version: 1,
    history: [],
    capability: "Authorize an effect",
  };
  const providers = {
    owner: true,
    spaceId: "one",
    procedure: "Export v3",
    grant: "Held",
    minor: 800,
    limit: 1500,
    currency: "USD",
    links: [link],
  };
  details = {
    ...details,
    providers,
    proof: { status: "unavailable", expires: null, reference: null },
  };
  const ui = render(<Desk />);
  fireEvent.click(button("Inspect work"));
  expect(screen.getByText(/\$8.00 of \$15.00/)).toBeTruthy();
  fireEvent.click(screen.getByText("Space connections"));
  fireEvent.click(button("Pause Govern"));
  const prompt = () => screen.getByLabelText("Reason for this change");
  fireEvent.change(prompt(), { target: { value: "Investigate" } });
  cache.online = false;
  ui.rerender(<Desk />);
  fireEvent.click(button("Confirm change"));
  expect(cache.mutate).not.toHaveBeenCalled();
  cache.online = true;
  link.revision++;
  ui.rerender(<Desk />);
  expect(screen.queryByLabelText("Reason for this change")).toBeNull();
  fireEvent.click(button("Pause Govern"));
  fireEvent.change(prompt(), { target: { value: "Pause here" } });
  fireEvent.click(button("Confirm change"));
  await waitFor(() =>
    expect(cache.mutate).toHaveBeenCalledWith({
      provider: "govern",
      paused: true,
      spaceId: "one",
      reason: "Pause here",
      revision: 4,
    }),
  );
  providers.owner = false;
  ui.rerender(<Desk />);
  expect(screen.queryByText("Pause Govern")).toBeNull();
});
