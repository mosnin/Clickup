"use client";

import { useEffect, useState } from "react";
import { useMutation, useQuery } from "convex/react";
import { Delete, Pause, Play } from "@/components/jiggicons";
import { api } from "@convex/_generated/api";
import type { Doc, Id } from "@convex/_generated/dataModel";
import { Button } from "@/components/ui/button";
import { useToast } from "@/components/toast";
import { formatDuration, formatDurationCoarse } from "@/lib/duration";
import { cn } from "@/lib/utils";
import { useNow } from "@/lib/use-now";

export function TimeTracker({ taskId }: { taskId: Id<"tasks"> }) {
  const entries = useQuery(api.timeEntries.listForTask, { taskId });
  const running = useQuery(api.timeEntries.runningForCurrent, {});
  const now = useNow(60_000);
  const start = useMutation(api.timeEntries.start);
  const stop = useMutation(api.timeEntries.stop);

  if (entries === undefined || running === undefined) {
    return <div className="h-12 animate-pulse rounded-2xl bg-muted/40" />;
  }

  const myRunningOnThisTask =
    running && running.taskId === taskId ? running : null;
  const total = entries.reduce((sum, e) => {
    if (e.endedAt && e.durationMs) return sum + e.durationMs;
    if (!e.endedAt) return sum + (now - e.startedAt);
    return sum;
  }, 0);

  return (
    <div className="space-y-3">
      <div className="flex flex-col gap-2 rounded-2xl panel p-3 sm:flex-row sm:items-center">
        {myRunningOnThisTask ? (
          <RunningPanel
            entry={myRunningOnThisTask}
            onStop={() => stop({})}
          />
        ) : (
          <>
            <span className="text-xs text-muted-foreground">
              Total tracked: {formatDurationCoarse(total)}
            </span>
            <Button
              type="button"
              size="sm"
              className="ml-auto"
              onClick={() => start({ taskId })}
            >
              <Play className="size-3.5" /> Start timer
            </Button>
          </>
        )}
      </div>

      {entries.length > 0 && (
        <ul className="space-y-1">
          {entries.map((entry) => (
            <EntryRow key={entry._id} entry={entry} />
          ))}
        </ul>
      )}
    </div>
  );
}

function RunningPanel({
  entry,
  onStop,
}: {
  entry: Doc<"timeEntries">;
  onStop: () => void;
}) {
  const ms = useElapsed(entry.startedAt);
  return (
    <>
      <span className="inline-flex items-center gap-2 text-sm">
        <span
          aria-hidden
          className="inline-block size-2 animate-pulse rounded-full bg-red-500"
        />
        Running, {formatDuration(ms)}
      </span>
      <Button
        type="button"
        size="sm"
        variant="outline"
        className="ml-auto"
        onClick={onStop}
      >
        <Pause className="size-3.5" /> Stop
      </Button>
    </>
  );
}

function EntryRow({ entry }: { entry: Doc<"timeEntries"> }) {
  const update = useMutation(api.timeEntries.update);
  const remove = useMutation(api.timeEntries.remove);
  const { toast } = useToast();
  const [description, setDescription] = useState(entry.description ?? "");
  const [deleting, setDeleting] = useState(false);
  const now = useNow(60_000);
  if (deleting) return null;
  const ms = entry.endedAt
    ? entry.durationMs ?? entry.endedAt - entry.startedAt
    : now - entry.startedAt;

  return (
    <li
      className={cn(
        "flex flex-col gap-2 rounded-2xl panel p-2 sm:flex-row sm:items-center",
        !entry.endedAt && "border-red-300/50",
      )}
    >
      <span className="text-xs text-muted-foreground sm:w-24">
        {formatDuration(ms)}
      </span>
      <input
        type="text"
        value={description}
        placeholder="What were you doing?"
        onChange={(e) => setDescription(e.currentTarget.value)}
        onBlur={() => {
          if (description !== (entry.description ?? "")) {
            update({ entryId: entry._id, description });
          }
        }}
        className="flex-1 rounded-full bg-transparent px-2 py-1 text-sm focus:bg-muted focus:outline-none"
      />
      <label className="flex items-center gap-1 text-xs text-muted-foreground">
        <input
          type="checkbox"
          checked={entry.billable}
          onChange={(e) =>
            update({ entryId: entry._id, billable: e.currentTarget.checked })
          }
        />
        Billable
      </label>
      <button
        type="button"
        aria-label="Delete entry"
        onClick={() => {
          setDeleting(true);
          toast("Time entry deleted", {
            action: { label: "Undo", onClick: () => setDeleting(false) },
            onExpire: () => {
              remove({ entryId: entry._id }).catch((err) => {
                setDeleting(false);
                toast(
                  err instanceof Error
                    ? err.message
                    : "Couldn't delete time entry",
                  { kind: "error" },
                );
              });
            },
          });
        }}
        className="tap-target text-xs text-muted-foreground hover:text-foreground"
      >
        <Delete className="size-3.5" />
      </button>
    </li>
  );
}

function useElapsed(startedAt: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);
  return Math.max(0, now - startedAt);
}
