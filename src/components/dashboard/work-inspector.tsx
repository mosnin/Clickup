"use client";
import { ProviderReview } from "./provider-review";
import { useState, useEffect } from "react";
import { useConvexConnectionState, useMutation, useQuery } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import { api } from "@convex/_generated/api";
import type { Id } from "@convex/_generated/dataModel";
import { Button } from "@/components/ui/button";
import {
  Sheet,
  SheetClose,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from "@/components/ui/sheet";

type Data = NonNullable<FunctionReturnType<typeof api.operations.inspect>>;
type Target = { id: Id<"commitments">; criterionId: string };
const choices = {
  challenge: [
    "Challenge evidence",
    "Dispute this review and hold acceptance until it is reopened and reviewed again.",
  ],
  reopen: [
    "Reopen review",
    "Start a new revision. Only this criterion loses its review. Owner acceptance must be renewed.",
  ],
  reassign: [
    "Reassign attempt",
    "Retire this attempt and queue the task for the selected agent. The planner still checks capacity. No wake is sent.",
  ],
  cancel: [
    "Cancel attempt",
    "Retire this attempt. The task, outstanding receipts and commitment remain.",
  ],
  passed: [
    "Pass review",
    "Confirm the evidence for this version as its independent reviewer.",
  ],
  failed: ["Fail review", "Record a failed review for this version."],
  accept: [
    "Accept work",
    "Accept the entire commitment and begin the outcome window.",
  ],
  met: ["Outcome met", "Record that the promised outcome was achieved."],
  missed: ["Outcome missed", "Record that the promised outcome was missed."],
  unknown: [
    "Outcome unknown",
    "Keep the outcome unresolved until there is evidence.",
  ],
} as const;
type Action = keyof typeof choices;
function Actions({
  target,
  data,
  online,
}: {
  target: Target;
  data: Data;
  online: boolean;
}) {
  const decide = useMutation(api.operations.decide),
    review = useMutation(api.commitments.review),
    accept = useMutation(api.commitments.accept),
    observe = useMutation(api.commitments.observe);
  const [draft, set] = useState<{
    action: Action;
    requestId: string;
    token: string;
  } | null>(null);
  const [reason, explain] = useState("");
  const [to, select] = useState("");
  const [busy, wait] = useState(false);
  const [message, say] = useState("");
  const options: Action[] = [];
  if (data.canReview) options.push("passed", "failed");
  if (data.canAccept) options.push("accept");
  if (data.canChallenge) options.push("challenge");
  if (data.canReopen) options.push("reopen");
  if (data.canRecover) options.push("reassign", "cancel");
  if (data.canObserve) options.push("met", "missed", "unknown");
  const changed =
    !!draft && (draft.token !== data.token || !options.includes(draft.action));
  const replacement = data.targets.find((t) => t.id === to);
  const blocked =
    !online ||
    busy ||
    changed ||
    !draft ||
    (draft.action !== "accept" && !reason.trim()) ||
    (draft.action === "reassign" && !replacement);
  async function submit() {
    if (blocked || !draft) return;
    wait(true);
    say("");
    const { requestId, action, token } = draft;
    const base = { id: target.id, revision: data.revision, requestId },
      reference = reason.trim();
    try {
      if (action === "accept") await accept({ ...base, basis: data.basis });
      else if (action === "passed" || action === "failed")
        await review({
          ...base,
          criterionId: target.criterionId,
          subject: data.subject,
          verdict: action,
          reference,
        });
      else if (
        action === "met" ||
        action === "missed" ||
        action === "unknown"
      ) {
        if (!data.acceptanceId) throw new Error("Stale outcome");
        await observe({
          ...base,
          acceptanceId: data.acceptanceId,
          previousId: data.observationId ?? undefined,
          result: action,
          reference,
        });
      } else
        await decide({
          ...base,
          criterionId: target.criterionId,
          token,
          action,
          reason: reference,
          to: action === "reassign" ? replacement?.id : undefined,
        });
      say("Recorded · " + choices[action][0]);
      set(null);
      explain("");
      select("");
    } catch {
      say(
        "Could not confirm this action. Check the latest record before retrying.",
      );
    } finally {
      wait(false);
    }
  }
  return (
    <section className="space-y-3 border-t pt-4">
      <h3 className="font-semibold">Available actions</h3>
      {!online && <p role="status">Offline · Reconnect to act</p>}
      {message && <p role="status">{message}</p>}
      {!draft ? (
        <div className="flex flex-wrap gap-2">
          {options.length === 0 && (
            <p className="text-muted-foreground">
              {data.enabled
                ? "No action available for your role at this step."
                : "Workspace writes are disabled."}
            </p>
          )}
          {options.map((action) => (
            <Button
              key={action}
              variant="outline"
              size="sm"
              disabled={!online}
              onClick={() => {
                say("");
                set({
                  action,
                  requestId: crypto.randomUUID(),
                  token: data.token,
                });
              }}
            >
              {choices[action][0]}
            </Button>
          ))}
        </div>
      ) : (
        <div className="space-y-3 rounded-xl border p-3">
          <p className="font-medium">{choices[draft.action][0]}</p>
          <p>{choices[draft.action][1]}</p>
          {changed && (
            <p role="alert">
              The work changed. Go back and review the current details.
            </p>
          )}
          {draft.action === "reassign" && (
            <>
              <label className="grid min-w-0 gap-1">
                Replacement agent
                <select
                  className="h-10 w-full min-w-0 truncate rounded-md border bg-background px-2 focus-visible:ring-2 focus-visible:ring-ring"
                  value={replacement?.id ?? ""}
                  disabled={busy}
                  onChange={(e) => select(e.target.value)}
                >
                  <option value="">
                    {data.targets.length
                      ? "Select an eligible agent"
                      : "No eligible replacement shown"}
                  </option>
                  {data.targets.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.name}
                    </option>
                  ))}
                </select>
              </label>
              {data.targetsPartial && (
                <p>Only the first 64 agents were checked.</p>
              )}
            </>
          )}
          {draft.action !== "accept" && (
            <label className="grid gap-1">
              {["challenge", "reopen", "reassign", "cancel"].includes(
                draft.action,
              )
                ? "Reason"
                : "Evidence reference"}
              <textarea
                rows={2}
                required
                value={reason}
                disabled={busy}
                onChange={(e) => explain(e.target.value)}
                maxLength={500}
                className="min-w-0 rounded-md border bg-background p-2 focus-visible:ring-2 focus-visible:ring-ring"
              />
            </label>
          )}
          <div className="flex flex-wrap gap-3">
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              onClick={() => {
                set(null);
                select("");
                explain("");
                say("");
              }}
            >
              Back
            </Button>
            <Button type="button" disabled={blocked} onClick={submit}>
              {busy ? "Recording…" : "Confirm action"}
            </Button>
          </div>
        </div>
      )}
    </section>
  );
}
const stamp = (ms: number) => new Date(ms).toLocaleString();
function RecordView({ target }: { target: Target }) {
  const [minute, tick] = useState(0);
  const d = useQuery(api.operations.inspect, { ...target, minute });
  const linked = !!d?.providers;
  useEffect(() => {
    if (!linked) return;
    const timer = setInterval(
      () => tick(Math.floor(Date.now() / 60000)),
      60000,
    );
    return () => clearInterval(timer);
  }, [linked]);
  const online = useConvexConnectionState().isWebSocketConnected;
  if (!d)
    return (
      <p role="status" className="p-4">
        {d === null
          ? "Access or work is no longer available."
          : "Loading review…"}
      </p>
    );
  return (
    <div className="min-h-0 space-y-4 overflow-y-auto border-t p-4 text-sm [overflow-wrap:anywhere]">
      <div className="space-y-1">
        <h3 className="font-semibold">{d.criterion}</h3>
        <p>
          {d.task} · Revision {d.revision}
        </p>
        <p className="text-muted-foreground">
          Review · {d.verification} {d.reference && " · " + d.reference}
        </p>
      </div>
      <div className="space-y-1 rounded-xl bg-muted p-3">
        <p className="font-medium">Remaining obligations</p>
        <p>
          {d.remaining.length
            ? d.remaining.join(" · ")
            : "No outstanding obligations"}
        </p>
        {d.generation !== null && (
          <p>
            Attempt {d.generation} · {d.attempt} ·{" "}
            {d.delivery.replaceAll("_", " ")}
          </p>
        )}
        {d.recovery && <p>Recovery · {d.recovery}</p>}
      </div>
      {d.providers && (
        <ProviderReview data={d.providers} proof={d.proof} online={online} />
      )}
      <Actions target={target} data={d} online={online} />
      <section className="space-y-2 border-t pt-4">
        <h3 className="font-semibold">External receipts</h3>
        {!d.receipts.length && (
          <p className="text-muted-foreground">
            No external effects recorded for this task.
          </p>
        )}
        {d.receipts.map((r, i) => (
          <div className="space-y-1 rounded-lg border p-3" key={i}>
            <p>
              {r.action} · {r.state}
            </p>
            <p>
              Attempt {r.generation} · Send {r.sequence} · {stamp(r.at)}
            </p>
            {r.reference && <p>Receipt · {r.reference}</p>}
            {r.nextCheck && <p>Next check · {stamp(r.nextCheck)}</p>}
          </div>
        ))}
        {d.receiptsMore && <p>Showing a limited set of receipts.</p>}
      </section>
      <section className="space-y-2 border-t pt-4">
        <h3 className="font-semibold">Operator history</h3>
        {!d.history.length && (
          <p className="text-muted-foreground">
            No recovery or alert responses yet.
          </p>
        )}
        {d.history.map((h, i) => (
          <div key={i} className="border-l-2 pl-3">
            <p>
              {h.action} · {h.title}
            </p>
            <p className="text-xs text-muted-foreground">
              Revision {h.revision} · {stamp(h.at)} · {h.actor}
              {h.generation !== null && " · Attempt " + h.generation}
            </p>
            {h.target && <p>Replacement · {h.target}</p>}
            {h.reason && <p>{h.reason}</p>}
          </div>
        ))}
        {d.historyMore && <p>Showing the latest 12 responses.</p>}
      </section>
    </div>
  );
}
export function WorkInspector({
  id,
  criteria,
}: {
  id: Target["id"];
  criteria: { id: string; criterion: string }[];
}) {
  const [open, toggle] = useState(false);
  const [selected, pick] = useState("");
  const active = criteria.find((c) => c.id === selected) ?? criteria[0];
  if (!active) return null;
  return (
    <Sheet open={open} onOpenChange={toggle}>
      <SheetTrigger asChild>
        <Button variant="outline" size="sm" type="button">
          Inspect work
        </Button>
      </SheetTrigger>
      <SheetContent
        showCloseButton={false}
        className="w-full gap-0 sm:max-w-xl"
      >
        <SheetHeader className="mr-16 shrink-0">
          <SheetTitle>Review and recovery</SheetTitle>
          <SheetDescription>
            Inspect evidence, actions and outstanding work.
          </SheetDescription>
        </SheetHeader>
        <div className="absolute right-3 top-3">
          <SheetClose asChild>
            <Button type="button" size="sm" variant="outline">
              Close
            </Button>
          </SheetClose>
        </div>
        {criteria.length > 1 && (
          <label className="grid min-w-0 gap-1 px-4 pb-3 text-sm">
            Criterion
            <select
              value={active.id}
              onChange={(e) => pick(e.target.value)}
              className="h-10 min-w-0 truncate rounded-md border bg-background px-2 focus-visible:ring-2 focus-visible:ring-ring"
            >
              {criteria.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.criterion}
                </option>
              ))}
            </select>
          </label>
        )}
        {open && (
          <RecordView
            key={id + ":" + active.id}
            target={{ id, criterionId: active.id }}
          />
        )}
      </SheetContent>
    </Sheet>
  );
}
