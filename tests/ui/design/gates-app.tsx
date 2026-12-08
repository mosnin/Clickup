import { createRoot } from "react-dom/client";
import { ToastProvider } from "@/components/toast";
import { AppearanceProvider } from "@/components/appearance/appearance-provider";
import { BoardView } from "@/app/dashboard/l/[listId]/views/board-view";
import { TaskGates } from "@/components/dashboard/task-gates";
import type { Doc, Id } from "@convex/_generated/dataModel";
import { galleryData } from "./stubs/convex-react";

// Gates, drawn: the node on a board column's header, and the rows in a task's
// state rail. Real components, one stub between them and Convex. The rail
// cases are the states a gate actually spends its life in: gathering, with a
// claim somebody has to check; ready for a person; and decided past.

const NOW = Date.now();
const LIST = "list_1" as Id<"lists">;

const REVIEW_GATE = {
  title: "Review",
  decider: "people",
  criteria: [
    { id: "review", kind: "approvals", min: 1, excludeAuthor: true, must: true, label: "Someone else approves" },
  ],
};
const DOD_GATE = {
  title: "Definition of Done",
  decider: "people",
  criteria: [
    { id: "review", kind: "approvals", min: 2, excludeAuthor: true, must: true, label: "2 approvals" },
    { id: "demo", kind: "evidence", accepts: ["demo"], min: 1, must: true, label: "Demo" },
    { id: "checklist", kind: "checklist", must: true, label: "Checklist done" },
    { id: "notes", kind: "evidence", accepts: ["document"], min: 1, must: false, label: "Release notes" },
  ],
};

function status(id: string, name: string, category: string, position: number, gate?: unknown) {
  return {
    _id: id as Id<"listStatuses">,
    _creationTime: NOW,
    listId: LIST,
    name,
    color: "#a1a1aa",
    category,
    position,
    createdAt: NOW,
    ...(gate ? { gate } : {}),
  } as Doc<"listStatuses">;
}

const STATUSES = [
  status("s_todo", "To Do", "open", 0),
  status("s_review", "In review", "in_progress", 1, REVIEW_GATE),
  status("s_done", "Done", "complete", 2, DOD_GATE),
];

function task(id: string, title: string, statusId: string, position: number) {
  return {
    _id: id as Id<"tasks">,
    _creationTime: NOW,
    listId: LIST,
    title,
    statusId: statusId as Id<"listStatuses">,
    assigneeClerkIds: [],
    createdByClerkId: "user_2",
    position,
    createdAt: NOW,
  } as Doc<"tasks">;
}

const TASKS = [
  task("t1", "Migrate the billing tables", "s_todo", 0),
  task("t2", "Rate-limit the export endpoint", "s_review", 0),
  task("t3", "Ship the invoice PDF", "s_done", 0),
];

function criterion(over: Record<string, unknown>) {
  return {
    must: true,
    waived: false,
    have: 0,
    need: 1,
    verifiedBy: null,
    claimedBy: null,
    accepts: undefined,
    ...over,
  };
}

const GATHERING = {
  gateId: "g1",
  statusId: "s_done",
  statusName: "Done",
  title: "Definition of Done",
  decider: "people",
  state: "gathering",
  verdict: null,
  decision: null,
  mustTotal: 3,
  mustVerified: 1,
  outstanding: "",
  criteria: [
    criterion({ id: "review", kind: "approvals", label: "2 approvals", have: 1, need: 2, state: "missing", verifiedBy: { type: "user", name: "Grace" } }),
    criterion({ id: "demo", kind: "evidence", label: "Demo", state: "claimed", claimedBy: { type: "agent", name: "Scout" }, accepts: ["demo"] }),
    criterion({ id: "checklist", kind: "checklist", label: "Checklist done", have: 1, state: "verified" }),
    criterion({ id: "notes", kind: "evidence", label: "Release notes", must: false, state: "missing", accepts: ["document"] }),
  ],
  evidence: [
    { id: "e1", criterionId: "review", kind: "approval", result: "pass", byType: "user", byId: "user_3", byName: "Grace", verifies: null, invalidates: null, url: null, note: null, at: NOW - 3_600_000 },
    { id: "e2", criterionId: "demo", kind: "demo", result: "pass", byType: "agent", byId: "agent_scout", byName: "Scout", verifies: null, invalidates: null, url: "https://example.com/demo", note: "Walkthrough, 2 min", at: NOW - 600_000 },
  ],
};

const READY = {
  ...GATHERING,
  gateId: "g2",
  title: "Review",
  statusId: "s_review",
  statusName: "In review",
  state: "ready",
  mustTotal: 1,
  mustVerified: 1,
  criteria: [
    criterion({ id: "review", kind: "approvals", label: "Someone else approves", have: 1, state: "verified", verifiedBy: { type: "user", name: "Grace" } }),
  ],
  evidence: [],
};

const HELD = {
  ...GATHERING,
  gateId: "g3",
  state: "decided",
  verdict: "hold",
  decision: { verdict: "hold", byType: "user", byId: "user_3", byName: "Grace", note: "Waiting on the finance sign-off" },
  criteria: GATHERING.criteria.map((c) => ({ ...c })),
};

const RAIL: Record<string, unknown[]> = {
  t_gathering: [GATHERING],
  t_ready: [READY],
  t_held: [HELD],
};
galleryData["gates.forTask"] = (args: { taskId: string }) => RAIL[args.taskId] ?? [];
galleryData["agents.listAssignableForList"] = [];
galleryData["sprints.listForList"] = [];
galleryData["pendingEffects.forList"] = [];

function Rail({ taskId, caption }: { taskId: string; caption: string }) {
  return (
    <div className="rail">
      <p className="cap">{caption}</p>
      <aside className="panel space-y-5 rounded-xl p-5">
        <TaskGates taskId={taskId as Id<"tasks">} />
      </aside>
    </div>
  );
}

function Gallery() {
  return (
    <>
      <h1>Gates</h1>
      <p className="note">What must be true before work moves on, on the board and on the task.</p>

      <h2>Board</h2>
      <div className="board" data-shot="board">
        <BoardView listId={LIST} tasks={TASKS} statuses={STATUSES} />
      </div>

      <h2>Task rail</h2>
      <div className="rails" data-shot="rail">
        <Rail taskId="t_gathering" caption="Gathering, a claim to check" />
        <Rail taskId="t_ready" caption="Ready for a person" />
        <Rail taskId="t_held" caption="Held" />
      </div>
    </>
  );
}

// ToastProvider outside AppearanceProvider, as in the other fixtures: the
// appearance provider reaches for the toast context itself.
createRoot(document.getElementById("root")!).render(
  <ToastProvider>
    <AppearanceProvider>
      <Gallery />
    </AppearanceProvider>
  </ToastProvider>,
);
