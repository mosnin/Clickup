"use client";

import { useRef } from "react";
import type { Doc, Id } from "@convex/_generated/dataModel";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { StatusPill } from "@/components/dashboard/status-pill";
import {
  PRIORITY_LABEL,
  PRIORITY_ORDER,
  PriorityChip,
  type TaskPriority,
} from "@/components/dashboard/priority";
import { cn } from "@/lib/utils";
import { formatDate, fromDateInputValue, toDateInputValue } from "@/lib/dates";

// A task's status, priority and dates as table cells: each is drawn the way
// the rest of the product draws it (the status pill, the priority chip, a
// date as text) and opens the design system's own control on click. The
// menus are Radix menus, so arrows, typeahead, Enter and Escape all work.

/** The status pill; a menu of the list's statuses. */
export function StatusCell({
  status,
  statuses,
  onChange,
}: {
  status: Doc<"listStatuses"> | undefined;
  statuses: Doc<"listStatuses">[];
  onChange: (statusId: Id<"listStatuses">) => void;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="bare"
          size="inline"
          aria-label={`Status: ${status?.name ?? "none"}`}
        >
          {status ? (
            <StatusPill status={status} />
          ) : (
            <span className="text-muted-foreground">None</span>
          )}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">
        <DropdownMenuRadioGroup
          value={status?._id}
          onValueChange={(v) => onChange(v as Id<"listStatuses">)}
        >
          {statuses.map((s) => (
            <DropdownMenuRadioItem key={s._id} value={s._id}>
              {s.name}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** The quiet priority chip; a menu of the four priorities and None. */
export function PriorityCell({
  priority,
  onChange,
}: {
  priority: TaskPriority | undefined;
  onChange: (priority: TaskPriority | null) => void;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="bare"
          size="inline"
          aria-label={`Priority: ${priority ? PRIORITY_LABEL[priority] : "none"}`}
        >
          {priority ? (
            <PriorityChip priority={priority} />
          ) : (
            <span className="text-tiny text-muted-foreground">None</span>
          )}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">
        <DropdownMenuRadioGroup
          value={priority ?? ""}
          // An explicit null clears it: undefined would be dropped from the
          // wire and the clear silently ignored.
          onValueChange={(v) => onChange((v || null) as TaskPriority | null)}
        >
          {PRIORITY_ORDER.map((p) => (
            <DropdownMenuRadioItem key={p} value={p}>
              {PRIORITY_LABEL[p]}
            </DropdownMenuRadioItem>
          ))}
          <DropdownMenuRadioItem value="">None</DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * A date as text ("Dec 6"); clicking it opens the browser's own date
 * control, which is the one date control the product uses everywhere.
 */
export function DateCell({
  label,
  value,
  onChange,
}: {
  /** Accessible name, e.g. "Due date". */
  label: string;
  value: number | undefined;
  onChange: (value: number | null) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const sameYear =
    value !== undefined &&
    new Date(value).getFullYear() === new Date().getFullYear();
  return (
    <span className="relative inline-flex">
      <Button
        variant="bare"
        size="inline"
        aria-label={
          value === undefined
            ? `${label}: none`
            : `${label}: ${formatDate(value, { month: "long", day: "numeric", year: "numeric" })}`
        }
        onClick={() => {
          const el = input.current;
          if (!el) return;
          if (typeof el.showPicker === "function") el.showPicker();
          else el.focus();
        }}
      >
        <span
          className={cn(
            "ui-figure text-xs",
            value === undefined && "text-muted-foreground",
          )}
        >
          {value === undefined
            ? "None"
            : formatDate(
                value,
                sameYear
                  ? { month: "short", day: "numeric" }
                  : { month: "short", day: "numeric", year: "numeric" },
              )}
        </span>
      </Button>
      <Input
        ref={input}
        type="date"
        tabIndex={-1}
        aria-hidden
        value={value === undefined ? "" : toDateInputValue(value)}
        onChange={(e) =>
          onChange(fromDateInputValue(e.currentTarget.value) ?? null)
        }
        className="sr-only"
      />
    </span>
  );
}
