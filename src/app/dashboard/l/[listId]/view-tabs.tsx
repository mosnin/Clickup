"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { Calendar, Dashboard, GanttChart, LayoutColumnThree, LayoutRowThree, List, Network, People, Table } from "@/components/jiggicons";
import type { Id } from "@convex/_generated/dataModel";
import { cn } from "@/lib/utils";

export type ViewKey =
  | "overview"
  | "list"
  | "board"
  | "calendar"
  | "gantt"
  | "timeline"
  | "table"
  | "workload"
  | "network";

const VIEW_KEYS: ViewKey[] = [
  "overview",
  "list",
  "board",
  "calendar",
  "gantt",
  "timeline",
  "table",
  "workload",
  "network",
];

export function isViewKey(value: unknown): value is ViewKey {
  return typeof value === "string" && (VIEW_KEYS as string[]).includes(value);
}

const VIEWS: { key: ViewKey; label: string; Icon: typeof List }[] = [
  { key: "overview", label: "Overview", Icon: Dashboard },
  { key: "list", label: "List", Icon: List },
  { key: "board", label: "Board", Icon: LayoutColumnThree },
  { key: "calendar", label: "Calendar", Icon: Calendar },
  { key: "gantt", label: "Gantt", Icon: GanttChart },
  { key: "timeline", label: "Timeline", Icon: LayoutRowThree },
  { key: "table", label: "Table", Icon: Table },
  { key: "workload", label: "Workload", Icon: People },
  { key: "network", label: "Network", Icon: Network },
];

export function ViewTabs({
  listId,
  active,
  defaultView = "list",
}: {
  listId: Id<"lists">;
  active: ViewKey;
  /** The view a bare URL (no ?view=) resolves to — the list's configured
   * default. Its tab drops the param; every other tab sets it explicitly. */
  defaultView?: ViewKey;
}) {
  const searchParams = useSearchParams();
  // Preserve active filters (?f=, ?pri=) when switching views.
  function href(key: ViewKey): string {
    const params = new URLSearchParams(searchParams.toString());
    if (key === defaultView) params.delete("view");
    else params.set("view", key);
    const qs = params.toString();
    return qs ? `/dashboard/l/${listId}?${qs}` : `/dashboard/l/${listId}`;
  }
  return (
    // The app's raised-white-on-recessed-track segmented control
    // (`.segmented`/`.segmented-on`, straight from globals.css) — same look
    // as every other view/mode toggle. Still a `<nav>` of real `<Link>`s
    // (not the Tabs primitive): this strip changes the URL and needs
    // `aria-current`, ⌘-click and shareable addresses, which a tablist
    // built for in-page panes doesn't give you.
    <nav aria-label="Views" className="max-w-full overflow-x-auto overscroll-x-contain">
      <div className="segmented">
        {VIEWS.map(({ key, label, Icon }) => (
          <Link
            key={key}
            href={href(key)}
            aria-current={active === key ? "page" : undefined}
            className={cn(
              "inline-flex flex-shrink-0 items-center gap-1.5",
              active === key && "segmented-on",
            )}
          >
            <Icon variant={active === key ? "solid" : "outline"} className="size-4" />
            <span>{label}</span>
          </Link>
        ))}
      </div>
    </nav>
  );
}
