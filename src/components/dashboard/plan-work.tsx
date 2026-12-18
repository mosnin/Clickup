"use client";

import { useState } from "react";
import {
  useConvex,
  useConvexConnectionState,
  useMutation,
  useQuery,
} from "convex/react";
import { api } from "@convex/_generated/api";
import type { Doc, Id } from "@convex/_generated/dataModel";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Sheet,
  SheetContent,
  SheetClose,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from "@/components/ui/sheet";
import { CommitmentEditor, Choice } from "./commitment-editor";

type Source = Doc<"commitments">["source"];
type List = {
  listId: Id<"lists">;
  tasks: Pick<Doc<"tasks">, "_id" | "title">[];
};
type Entry = List | { source: Source };

export function PlanWork(props: Entry) {
  const [open, setOpen] = useState(false);
  const direct = "source" in props;
  return (
    <Sheet open={open} onOpenChange={setOpen}>
      <SheetTrigger asChild>
        <Button type="button" variant="outline" size="sm">
          {direct ? "Plan commitment" : "Plan work"}
        </Button>
      </SheetTrigger>
      <SheetContent
        showCloseButton={false}
        className="w-full gap-0 sm:max-w-xl"
      >
        <SheetHeader className="mr-16 shrink-0">
          <SheetTitle>{direct ? "Plan commitment" : "Plan work"}</SheetTitle>
          <SheetDescription>
            {direct
              ? "Preview changes before saving."
              : "Add a task now or explore a commitment."}
          </SheetDescription>
        </SheetHeader>
        <div className="absolute right-3 top-3">
          <SheetClose asChild>
            <Button type="button" variant="outline" size="sm">
              Close
            </Button>
          </SheetClose>
        </div>
        {open && (
          <Work key={direct ? props.source.id : props.listId} {...props} />
        )}
      </SheetContent>
    </Sheet>
  );
}
function Work(props: Entry) {
  const online = useConvexConnectionState().isWebSocketConnected;
  const [source, setSource] = useState<Source | null>(
    "source" in props ? props.source : null,
  );
  return (
    <div className="min-h-0 overflow-y-auto border-t p-5 text-sm [overflow-wrap:anywhere]">
      {!online && (
        <p role="status" className="mb-4 rounded-lg bg-muted p-3">
          Offline. Reconnect to create, preview or save.
        </p>
      )}
      {source ? (
        <ConnectedEditor source={source} online={online} />
      ) : (
        "listId" in props && (
          <FirstTask
            {...props}
            online={online}
            choose={(id) => setSource({ kind: "task", id })}
          />
        )
      )}
    </div>
  );
}
function FirstTask({
  listId,
  tasks,
  online,
  choose,
}: List & { online: boolean; choose: (id: Id<"tasks">) => void }) {
  const create = useMutation(api.tasks.create);
  const [title, setTitle] = useState("");
  const [created, setCreated] = useState<Id<"tasks"> | null>(null);
  const [selected, select] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState(false);
  const chosen = tasks.find((t) => t._id === selected);
  if (created)
    return (
      <div className="space-y-4">
        <p role="status">Task created. You can close this panel now.</p>
        <h3 className="font-medium">{title.trim()}</h3>
        <Button onClick={() => choose(created)}>Plan commitment</Button>
      </div>
    );
  return (
    <div className="space-y-6">
      <form
        className="space-y-3"
        onSubmit={async (e) => {
          e.preventDefault();
          if (!title.trim() || pending || !online) return;
          setPending(true);
          setError(false);
          try {
            setCreated(await create({ listId, title: title.trim() }));
          } catch {
            setError(true);
          } finally {
            setPending(false);
          }
        }}
      >
        <label className="grid gap-2 font-medium">
          New task
          <Input
            required
            value={title}
            disabled={pending}
            placeholder="What needs doing?"
            onChange={(e) => setTitle(e.target.value)}
          />
        </label>
        <Button disabled={!online || !title.trim() || pending}>
          {pending ? "Adding…" : "Create task"}
        </Button>
        {error && (
          <p role="alert">
            Creation could not be confirmed. Check the list before retrying.
          </p>
        )}
      </form>
      <div className="space-y-3 border-t pt-5">
        {tasks.length ? (
          <>
            <Choice
              label="Start from an existing task"
              value={chosen ? selected : ""}
              onChange={select}
            >
              <option value="">Choose a task</option>
              {tasks.map((t) => (
                <option key={t._id} value={t._id}>
                  {t.title}
                </option>
              ))}
            </Choice>
            <Button
              variant="outline"
              disabled={!chosen || pending || !online}
              onClick={() => chosen && choose(chosen._id)}
            >
              Plan commitment
            </Button>
          </>
        ) : (
          <p className="text-muted-foreground">
            Create your first task to preview a commitment. You can choose a
            reviewer later.
          </p>
        )}
      </div>
    </div>
  );
}
function ConnectedEditor({
  source,
  online,
}: {
  source: Source;
  online: boolean;
}) {
  const data = useQuery(api.commitments.editor, { source });
  const convex = useConvex();
  const create = useMutation(api.commitments.create);
  const amend = useMutation(api.commitments.amend);
  const [saved, setSaved] = useState<number | null>(null);
  if (data === undefined) return <p role="status">Loading work…</p>;
  if (!data)
    return (
      <p role="status">
        Work unavailable. Check workspace access or return to your tasks.
      </p>
    );
  if (saved !== null)
    return (
      <p role="status">
        Commitment saved · Revision {saved}. Return to the work to track review
        and acceptance.
      </p>
    );
  if (!data.tasks.length)
    return <p role="status">Add an accessible task to this plan first.</p>;
  return (
    <CommitmentEditor
      key={data.actor}
      data={data}
      online={online}
      preview={(terms) =>
        convex.query(api.commitments.preview, {
          source,
          terms,
          revision: data.revision,
        })
      }
      save={async (command) => {
        const { reason, ...payload } = command;
        const result = data.id
          ? await amend({
              ...payload,
              id: data.id,
              revision: data.revision,
              reason,
            })
          : await create({ ...payload, source });
        setSaved(result.revision);
      }}
    />
  );
}
