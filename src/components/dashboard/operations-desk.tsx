"use client";
import { WorkInspector } from "./work-inspector";
import Link from "next/link";
import { useEffect, useState } from "react";
import { useQuery, useMutation, useConvexConnectionState } from "convex/react";
import { api } from "@convex/_generated/api";
import { Button } from "@/components/ui/button";

export const deskPanels = [
  { id: "deskDecisions", title: "Decisions", span: "lg:col-span-2" },
  { id: "deskCapacity", title: "Agent capacity", span: "" },
  { id: "deskRisk", title: "Commitments at risk", span: "lg:col-span-2" },
  { id: "deskResults", title: "Results due", span: "" },
] as const;
type DeskId = (typeof deskPanels)[number]["id"];
export function isDeskId(id: string): id is DeskId {
  return deskPanels.some((p) => p.id === id);
}
export function addDesk(order: string[]) {
  return [
    ...deskPanels.map((p) => p.id).filter((id) => !order.includes(id)),
    ...order,
  ];
}
export function useDesk(order: string[]) {
  const enabled = order.some(isDeskId);
  const tree = useQuery(api.sidebar.tree, enabled ? {} : "skip");
  const [selection, pick] = useState("");
  const [stack, go] = useState<string[]>([]);
  const [minute, tick] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    const timer = setInterval(
      () => tick(Math.floor(Date.now() / 60000)),
      60000,
    );
    return () => clearInterval(timer);
  }, [enabled]);
  const spaces =
    tree?.workspaces.flatMap((w) =>
      w.spaces.map((s) => ({ id: s._id, name: w.name + " / " + s.name })),
    ) ?? [];
  const active = selection ? spaces.find((s) => s.id === selection) : spaces[0];
  const cursor = stack.at(-1) ?? null;
  const page = useQuery(
    api.operations.desk,
    enabled &&
      active &&
      order.some((id) => isDeskId(id) && id !== "deskCapacity")
      ? { spaceId: active.id, cursor, minute }
      : "skip",
  );
  const capacity = useQuery(
    api.operations.capacity,
    enabled && active && order.includes("deskCapacity")
      ? { spaceId: active.id, minute }
      : "skip",
  );
  return {
    active,
    spaces,
    loading: tree === undefined,
    page,
    capacity,
    enabled,
    choose: (id: string) => {
      pick(id);
      go([]);
    },
    number: stack.length + 1,
    previous: () => go(stack.slice(0, -1)),
    next: () => {
      if (page?.next && active) {
        pick(active.id);
        go([...stack, page.next]);
      }
    },
  };
}
type Desk = ReturnType<typeof useDesk>;
export function DeskControls({ desk }: { desk: Desk }) {
  if (!desk.enabled) return null;
  if (desk.loading) return <p role="status">Loading workspace access…</p>;
  if (!desk.spaces.length)
    return (
      <p role="status">
        Choose a space in a workspace to use the operations desk.
      </p>
    );
  return (
    <div className="flex flex-wrap items-center gap-3 text-sm">
      <label className="flex min-w-0 flex-wrap items-center gap-2 font-medium">
        Operations desk
        <select
          className="h-10 min-w-0 max-w-full truncate rounded-md border bg-background px-3 text-sm focus-visible:ring-2 focus-visible:ring-ring"
          value={desk.active?.id ?? ""}
          onChange={(e) => desk.choose(e.target.value)}
        >
          {!desk.active && <option value="">Choose a space</option>}
          {desk.spaces.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </select>
      </label>
      {desk.active && (desk.number > 1 || desk.page?.next) && (
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            disabled={desk.number === 1}
            onClick={desk.previous}
          >
            Previous
          </Button>
          <span aria-live="polite">Page {desk.number}</span>
          <Button
            variant="outline"
            size="sm"
            disabled={!desk.page?.next}
            onClick={desk.next}
          >
            Next
          </Button>
          <span className="text-xs text-muted-foreground">
            Priorities on this page only
          </span>
        </div>
      )}
    </div>
  );
}
const date = (n: number) =>
  new Date(n).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
type Item = NonNullable<Desk["page"]>["items"][number];
type Issue = Item["issues"][number];
function Condition({ item, issue }: { item: Item; issue: Issue }) {
  const respond = useMutation(api.operations.attention);
  const online = useConvexConnectionState().isWebSocketConnected;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  async function act(action: "acknowledge" | "snooze" | "resume") {
    if (!online || busy) return;
    setBusy(true);
    setError(false);
    try {
      await respond({
        id: item.id,
        revision: item.revision,
        key: issue.key,
        token: issue.token,
        action,
        requestId: crypto.randomUUID(),
      });
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="space-y-2 rounded-lg bg-muted p-3">
      <p className="font-medium">
        {issue.severity === "stop"
          ? "Stop"
          : issue.severity === "high"
            ? "High"
            : "Watch"}{" "}
        · {issue.title}
        {issue.count > 1 ? " × " + issue.count : ""}
      </p>
      <p>{issue.next}</p>
      <p className="text-xs text-muted-foreground">
        {item.owner} · {issue.status} · Next check {date(issue.nextCheck)}
      </p>
      <details>
        <summary className="cursor-pointer text-xs font-medium">
          Resolution rule
        </summary>
        <p className="pt-1 text-xs">
          {issue.resolves}. Acknowledgment never approves work.
        </p>
      </details>
      {item.canAct && (
        <div className="flex flex-wrap gap-2">
          {issue.status === "open" ? (
            <>
              <Button
                size="sm"
                variant="outline"
                disabled={!online || busy}
                onClick={() => act("acknowledge")}
              >
                Acknowledge
              </Button>
              {issue.severity !== "stop" && issue.nextCheck > 0 && (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={!online || busy || !issue.canSnooze}
                  onClick={() => act("snooze")}
                >
                  Snooze until check
                </Button>
              )}
            </>
          ) : (
            <Button
              size="sm"
              variant="outline"
              disabled={!online || busy}
              onClick={() => act("resume")}
            >
              Resume
            </Button>
          )}
        </div>
      )}
      {!online && <p role="status">Offline · Actions paused</p>}
      {error && (
        <p role="alert">
          This response could not be saved. Check the current issue.
        </p>
      )}
    </div>
  );
}
function urgency(x: Item) {
  if (x.issues.some((i) => i.severity === "stop")) return 0;
  if (x.issues.every((i) => i.status === "snoozed")) return 2;
  return 1;
}

function Content({ desk, id }: { desk: Desk; id: DeskId }) {
  if (!desk.active)
    return <p>{desk.loading ? "Loading…" : "Select an accessible space."}</p>;
  const data = desk.page;
  if (id === "deskCapacity") {
    const c = desk.capacity;
    if (!c)
      return (
        <p>{c === null ? "Access unavailable." : "Checking agent load…"}</p>
      );
    return (
      <div className="space-y-3">
        <p>
          <strong className="text-3xl font-semibold tabular-nums">
            {c.available}
          </strong>{" "}
          of {c.total} slots free
        </p>
        <p>
          {c.occupied} occupied · {c.reserved} awaiting pickup
        </p>
        <p className="text-xs text-muted-foreground">
          {c.partial
            ? "Partial count across the first 24 workspace agents."
            : "Workspace total."}{" "}
          Skills, list access and dispatch limits still apply.
        </p>
      </div>
    );
  }
  if (!data)
    return <p>{data === null ? "Access unavailable." : "Checking work…"}</p>;
  const items = data.items
    .filter((item) =>
      id === "deskDecisions"
        ? !!item.decision
        : id === "deskRisk"
          ? item.issues.length > 0
          : item.measureBy !== null && item.outcome !== "met",
    )
    .sort((a, b) =>
      id === "deskResults"
        ? (a.measureBy ?? 0) - (b.measureBy ?? 0)
        : (id === "deskRisk" ? urgency(a) - urgency(b) : 0) ||
          a.deadline - b.deadline ||
          Number(b.importance === "protected") -
            Number(a.importance === "protected") ||
          a.id.localeCompare(b.id),
    );
  if (!items.length)
    return (
      <p className="text-muted-foreground">
        {data.items.length === 0
          ? "No commitments on this page. Open a task to plan one."
          : "Nothing to show on this page."}
      </p>
    );
  return (
    <ul className="divide-y">
      {items.map((item) => (
        <li key={item.id} className="space-y-1 py-3">
          <p className="font-medium">{item.objective}</p>
          <p className="text-xs text-muted-foreground">
            Revision {item.revision} ·{" "}
            {id === "deskResults"
              ? "Measure by " + date(item.measureBy!)
              : "Due " + date(item.deadline)}
          </p>
          {id === "deskRisk" ? (
            item.issues.map((issue) => (
              <Condition key={issue.token} item={item} issue={issue} />
            ))
          ) : (
            <p>{id === "deskDecisions" ? item.decision : item.outcome}</p>
          )}
          <div className="pt-1">
            <WorkInspector id={item.id} criteria={item.criteria} />
          </div>
          {item.taskId && item.listId ? (
            <Link
              className="inline-block py-1 text-xs font-medium underline underline-offset-4"
              href={`/dashboard/l/${item.listId}/t/${item.taskId}`}
            >
              Open task
            </Link>
          ) : (
            <p>Source unavailable</p>
          )}
        </li>
      ))}
    </ul>
  );
}
export function DeskPanel({ desk, id }: { desk: Desk; id: DeskId }) {
  const title = deskPanels.find((p) => p.id === id)!.title;
  return (
    <section
      aria-label={title}
      className="h-full min-w-0 overflow-y-auto p-4 text-sm [overflow-wrap:anywhere]"
    >
      <h2 className="mb-3 font-semibold">{title}</h2>
      <Content desk={desk} id={id} />
    </section>
  );
}
