"use client";

/**
 * The Task card: an agent points at a task by id, and the viewer sees the real one, read through
 * `tasks.card` (the same `requireTaskAccess` as the task page). It links to the task; every change happens
 * there, through the cores. The agent supplies nothing but the id.
 */
import Link from "next/link";
import { useQuery } from "convex/react";
import { api } from "@convex/_generated/api";
import { formatDate } from "@/lib/dates";
import { cn } from "@/lib/utils";

export function TaskBlock({ id }: { id: string }) {
  const task = useQuery(api.tasks.card, { id: typeof id === "string" ? id.slice(0, 64) : "" });
  // Fixed height while it loads, so the card never jumps.
  if (task === undefined) return <div aria-hidden className="bento-tile h-14 animate-pulse motion-reduce:animate-none" />;
  if (task === null) return <p className="text-sm text-muted-foreground">This task isn&apos;t available.</p>;
  const closed = task.status?.category === "complete" || task.status?.category === "closed";
  return (
    <Link href={task.href} className="bento-tile flex h-14 items-center gap-3 px-3 transition-colors hover:bg-accent">
      <div className="min-w-0 flex-1">
        <div className={cn("truncate text-sm font-medium", closed && "text-muted-foreground line-through")}>{task.title}</div>
        {task.dueDate && <div className="truncate text-xs text-muted-foreground">Due {formatDate(task.dueDate)}</div>}
      </div>
      {task.status && <span className="ui-chip shrink-0 px-2 py-0.5 text-xs text-muted-foreground">{task.status.name}</span>}
    </Link>
  );
}
