"use client";
import { WorkInspector } from "./work-inspector";
import { useQuery } from "convex/react";
import type { Doc } from "@convex/_generated/dataModel";
import { api } from "@convex/_generated/api";

function stateLabel(value: string) {
  if (value === "poll_required") return "Awaiting pickup";
  if (value === "stale") return "Review needed";
  return (value.charAt(0).toUpperCase() + value.slice(1)).replaceAll("_", " ");
}
function Field({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0">
      <dt className="text-tiny text-muted-foreground">{label}</dt>
      <dd className="break-words text-sm font-medium">{stateLabel(value)}</dd>
    </div>
  );
}
export function CommitmentPanel({
  source,
}: {
  source: Doc<"commitments">["source"];
}) {
  const data = useQuery(api.commitments.forSource, { source });
  if (!data?.records?.length) return null;
  return (
    <section aria-label="Commitments" className="min-w-0 space-y-3">
      {data.records.map((item) => (
        <details
          key={item.id}
          className="rounded-xl border border-border bg-background p-3 text-sm"
        >
          <summary className="cursor-pointer break-words font-medium focus-visible:outline-offset-2">
            <span className="text-tiny text-muted-foreground">
              Commitment · Revision {item.revision}
            </span>
            <span className="mt-1 block [overflow-wrap:anywhere]">
              {item.objective}
            </span>
            <span className="mt-2 block text-xs text-muted-foreground">
              Verification · {stateLabel(item.verification)} &nbsp; Acceptance ·{" "}
              {stateLabel(item.acceptance)} &nbsp; Outcome ·{" "}
              {stateLabel(item.outcome)}
            </span>
          </summary>
          <p className="mt-3 text-xs text-muted-foreground">
            Due{" "}
            {new Intl.DateTimeFormat("en-US", {
              dateStyle: "medium",
              timeStyle: "short",
              timeZone: item.timeZone,
            }).format(item.deadline)}{" "}
            · {item.timeZone}
          </p>
          <div className="mt-2">
            <WorkInspector id={item.id} criteria={item.requirements} />
          </div>
          {item.requirements.map((r) => (
            <div
              key={r.id}
              className="mt-3 space-y-2 border-t border-border pt-3 [overflow-wrap:anywhere]"
            >
              <p className="font-medium">{r.criterion}</p>
              <p className="text-xs text-muted-foreground">
                Input {r.subjectRevision} · Requires {r.evidence}
              </p>
              <dl className="grid grid-cols-[repeat(auto-fit,minmax(7rem,1fr))] gap-2">
                <Field label="Delivery" value={r.delivery} />
                <Field
                  label={
                    r.generation === null
                      ? "Attempt"
                      : "Attempt " + r.generation
                  }
                  value={r.attempt}
                />
                <Field label="Verification" value={r.verification} />
              </dl>
              {r.blocker && (
                <p className="font-medium text-brand-700 dark:text-brand-500">
                  Blocked · {stateLabel(r.blocker)}
                </p>
              )}
              {r.reference && (
                <p className="text-xs text-muted-foreground">
                  Review record · {r.reference}
                </p>
              )}
            </div>
          ))}
        </details>
      ))}
      {data.more && (
        <p className="text-xs text-muted-foreground">
          Showing the first three commitments. Open the related plans for
          additional commitments.
        </p>
      )}
    </section>
  );
}
