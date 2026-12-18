import { ListPage } from "@/app/dashboard/l/[listId]/list-page";
import { galleryData } from "./stubs/convex-react";
import { mountInShell } from "./shell-harness";

// The list page — the product's main list — inside the real shell.
//
// `?worst=1` is the break-ui fixture: unbreakable titles, non-Latin text, a
// three-digit count in one group and nothing in another. `?empty=1` is a list
// with no tasks at all.

const DAY = 24 * 60 * 60 * 1000;
const today = (() => {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d.getTime();
})();
const params = new URLSearchParams(window.location.search);
const WORST = params.has("worst");
const EMPTY = params.has("empty");

const statuses = [
  { _id: "st1", listId: "l1", name: "To Do", color: "#c9ccd4", category: "open", position: 0, createdAt: 0 },
  { _id: "st2", listId: "l1", name: "In Progress", color: "#a9c6f2", category: "in_progress", position: 1, createdAt: 0 },
  { _id: "st3", listId: "l1", name: "In review", color: "#e6defa", category: "in_progress", position: 2, createdAt: 0 },
  { _id: "st4", listId: "l1", name: "Complete", color: "#d5efde", category: "complete", position: 3, createdAt: 0 },
];

type Seed = [string, string, string | undefined, number | undefined];
const seeds: Seed[] = WORST
  ? [
      ["st1", "Reconcile_the_September_ledger_export_before_the_cutover_window_with_finance_and_legal_signoff", "urgent", today - 40 * DAY],
      ["st1", "請求書の照合 — 九月分の台帳エクスポートを移行前に確認する", "high", today],
      ["st1", "🚀🚀🚀 ship it", undefined, undefined],
      ["st1", "x", "low", today + 400 * DAY],
      ...Array.from({ length: 120 }, (_, i): Seed => ["st2", `Backfill ledger rows, batch ${i + 1} of 120`, "normal", today + i * DAY]),
      ["st4", "Delete the legacy webhook handler", undefined, today - 2 * DAY],
    ]
  : [
      ["st1", "Decide the cutover window with finance", "urgent", today - 2 * DAY],
      ["st1", "Write the rollback runbook", "high", today],
      ["st1", "Answer the pricing questions in #growth", undefined, today + 4 * DAY],
      ["st2", "Reconcile the September ledger export", "high", today - DAY],
      ["st2", "Backfill ledger rows for the 2024 fiscal year", "normal", today + 2 * DAY],
      ["st3", "Pricing page copy", "low", today + 6 * DAY],
      ["st4", "Ship the invite emails", undefined, today - 3 * DAY],
      ["st4", "Delete the legacy webhook handler", "normal", today - 5 * DAY],
    ];

const tasks = EMPTY
  ? []
  : seeds.map(([statusId, title, priority, dueDate], i) => ({
      _id: `t${i + 1}`,
      _creationTime: 0,
      listId: "l1",
      title,
      statusId,
      priority,
      dueDate,
      assigneeClerkIds: i % 3 === 0 ? ["u1"] : [],
      position: i,
      createdAt: 0,
    }));

galleryData["lists.get"] = {
  _id: "l1",
  name: WORST ? "Billing migration: Stripe to the internal ledger, every region, every currency" : "Backlog",
  parentType: "project",
  parentId: "p1",
  position: 0,
  createdAt: 0,
  projectStatus: "at_risk",
};
galleryData["tasks.listForList"] = tasks;
galleryData["listStatuses.listForList"] = statuses;
galleryData["customFields.listForList"] = [];
galleryData["favorites.isFavorite"] = false;
galleryData["savedViews.listForList"] = [];
galleryData["presence.forSurface"] = [];
galleryData["agents.listAssignableForList"] = [
  { id: "u1", name: "Ada Lovelace", kind: "user" },
];

mountInShell("/dashboard/l/l1", <ListPage listId="l1" initialView={params.get("view") ?? undefined} />);
