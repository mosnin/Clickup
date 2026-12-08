"use client";

// Adapted from yoji (Apache-2.0); see THIRD_PARTY_NOTICES.md.
//
// A grouped list: each group is a sticky header (chevron, name, count, and
// add/hide controls that appear on hover) over its rows. The rows are the
// room's own list style (`.ui-list`), so this arranges the existing row
// vocabulary in groups rather than introducing a second one. The CSS is the
// `.ui-group*` block in globals.css.
//
// Two forms, one header:
// - `ListGroup` for a list of rows, which folds by animating its row track;
// - `GroupHeader` alone, for a table, where the header is a `<th>` spanning the
//   columns and the caller hides the group's rows.

import { Button } from "@/components/ui/button";
import { Add, ChevronDown, EyeOff } from "@/components/jiggicons";
import { useState, type ReactNode } from "react";
import { cn } from "@/lib/utils";

export type GroupHeaderProps = {
  label: ReactNode;
  count: number;
  open: boolean;
  onToggle: () => void;
  /** Adds a row to this group; no button when absent. */
  onAdd?: () => void;
  /** Hides the whole group (the list offers it back); no button when absent. */
  onHide?: () => void;
  /** A name for the add and hide controls when `label` is not plain text. */
  name?: string;
  /** Anything else that belongs on the header's right, always visible. */
  trailing?: ReactNode;
};

/** The header's contents: put inside `.ui-group-head`. */
export function GroupHeader({
  label,
  count,
  open,
  onToggle,
  onAdd,
  onHide,
  name,
  trailing,
}: GroupHeaderProps) {
  const named = name ?? (typeof label === "string" ? label : "group");
  return (
    <>
      <Button
        type="button"
        variant="bare"
        size="inline"
        aria-expanded={open}
        onClick={onToggle}
        className="-ml-3.5 min-w-0 shrink justify-start"
      >
        <ChevronDown aria-hidden className="ui-group-chevron" />
        <span className="min-w-0 truncate">{label}</span>
        <span className="ui-group-count">{count}</span>
      </Button>
      {(onAdd || onHide) && (
        <span className="ui-group-actions">
          {onAdd && (
            <Button
              type="button"
              variant="quiet"
              size="icon-xs"
              aria-label={`Add to ${named}`}
              onClick={onAdd}
            >
              <Add aria-hidden className="size-3.5" />
            </Button>
          )}
          {onHide && (
            <Button
              type="button"
              variant="quiet"
              size="icon-xs"
              aria-label={`Hide ${named}`}
              onClick={onHide}
            >
              <EyeOff aria-hidden className="size-3.5" />
            </Button>
          )}
        </span>
      )}
      {trailing ? (
        <span
          className={cn(
            "flex flex-shrink-0 items-center gap-2",
            !(onAdd || onHide) && "ml-auto",
          )}
        >
          {trailing}
        </span>
      ) : null}
    </>
  );
}

/** One group of a list of rows: a sticky header over a foldable row track. */
export function ListGroup({
  label,
  count,
  defaultOpen = true,
  onAdd,
  onHide,
  name,
  trailing,
  empty,
  className,
  children,
}: Omit<GroupHeaderProps, "open" | "onToggle"> & {
  defaultOpen?: boolean;
  /** The one quiet line a group with no rows shows. */
  empty?: ReactNode;
  className?: string;
  children?: ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <section className={cn("ui-group", className)} data-open={open}>
      <h2 className="ui-group-head">
        <GroupHeader
          label={label}
          count={count}
          open={open}
          onToggle={() => setOpen((v) => !v)}
          onAdd={onAdd}
          onHide={onHide}
          name={name}
          trailing={trailing}
        />
      </h2>
      <div className="ui-group-body" inert={!open}>
        <div>
          {count === 0 && empty ? (
            <p className="ui-group-empty">{empty}</p>
          ) : (
            children
          )}
        </div>
      </div>
    </section>
  );
}

/** The line that offers hidden groups back. */
export function HiddenGroups({
  names,
  onShow,
}: {
  names: { key: string; label: string }[];
  onShow: (key: string) => void;
}) {
  if (names.length === 0) return null;
  return (
    <p className="ui-group-empty flex flex-wrap items-center gap-x-3 gap-y-1">
      <span>Hidden</span>
      {names.map((g) => (
        <Button
          key={g.key}
          type="button"
          variant="inline-link"
          size="inline"
          onClick={() => onShow(g.key)}
        >
          {g.label}
        </Button>
      ))}
    </p>
  );
}

/**
 * A group while it loads: a header bar over rows of the real row height, so
 * the list does not jump when the rows arrive.
 */
export function GroupSkeleton({ rows = 5 }: { rows?: number }) {
  return (
    <div className="ui-group" aria-hidden>
      <div className="ui-group-head">
        <span className="h-2.5 w-24 animate-pulse rounded-full bg-muted" />
      </div>
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="ui-group-row flex items-center gap-3 px-6">
          <span className="h-2.5 w-5 animate-pulse rounded-full bg-muted" />
          <span
            className="h-2.5 animate-pulse rounded-full bg-muted"
            style={{ width: `${40 + ((i * 17) % 35)}%` }}
          />
        </div>
      ))}
    </div>
  );
}
