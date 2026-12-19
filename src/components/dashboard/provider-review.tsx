"use client";
import { useState } from "react";
import type { FunctionReturnType } from "convex/server";
import { useMutation } from "convex/react";
import { api } from "@convex/_generated/api";
import { Button } from "@/components/ui/button";

type Review = NonNullable<FunctionReturnType<typeof api.operations.inspect>>;
type Data = NonNullable<Review["providers"]>;
const names = { pipes: "Pipes", govern: "Govern", poggle: "Poggle" };
function Connection({
  link,
  data,
  online,
}: {
  link: Data["links"][number];
  data: Data;
  online: boolean;
}) {
  const change = useMutation(api.providers.setPaused);
  const [reason, setReason] = useState("");
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const pause = link.status === "active";
  const name = names[link.provider];
  const label = (pause ? "Pause " : "Resume ") + name;
  async function commit() {
    if (!online || !reason.trim() || busy || !data.owner) return;
    setBusy(true);
    setFailed(false);
    try {
      await change({
        spaceId: data.spaceId,
        provider: link.provider,
        paused: pause,
        revision: link.revision,
        reason: reason.trim(),
      });
      setConfirm(false);
      setReason("");
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="space-y-2 py-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <p className="font-medium">
            {name} · {link.status}
          </p>
          <p className="text-xs text-muted-foreground">
            {link.capability} · v{link.version}
          </p>
        </div>
        {data.owner && (pause || link.status === "paused") && !confirm && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={!online}
            onClick={() => setConfirm(true)}
          >
            {label}
          </Button>
        )}
      </div>
      {data.owner && confirm && (
        <div className="space-y-2 rounded-lg bg-muted p-3">
          <p className="font-medium">{label} for this entire space?</p>
          <p>
            Local tasks and pending receipts remain. Linked work needs fresh
            authorization after reconnecting.
          </p>
          {link.provider === "poggle" && (
            <p>Existing proof will require fresh verification and review.</p>
          )}
          <label className="grid gap-1">
            Reason for this change
            <textarea
              maxLength={300}
              value={reason}
              disabled={busy}
              className="min-w-0 rounded-md border bg-background p-2"
              onChange={(e) => setReason(e.target.value)}
            />
          </label>
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => {
                setReason("");
                setConfirm(false);
                setFailed(false);
              }}
            >
              Keep current state
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={!online || busy || !reason.trim()}
              onClick={commit}
            >
              {busy ? "Saving…" : "Confirm change"}
            </Button>
          </div>
          {failed && (
            <p role="alert">
              Change unconfirmed. Check the connection and current revision.
            </p>
          )}
        </div>
      )}
      {link.history[0] && (
        <p className="text-xs text-muted-foreground">
          Last change · {link.history[0].reason}
        </p>
      )}
    </div>
  );
}
function money(minor: number, currency: string) {
  const format = new Intl.NumberFormat("en-US", {
    style: "currency",
    currency,
  });
  return format.format(
    minor / 10 ** (format.resolvedOptions().maximumFractionDigits ?? 2),
  );
}
export function ProviderReview({
  data,
  proof,
  online,
}: {
  data: Data;
  proof: Review["proof"];
  online: boolean;
}) {
  return (
    <section
      className="space-y-2 rounded-xl border p-3"
      aria-label="Provider review"
    >
      <h3 className="font-semibold">Linked review</h3>
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
        <dt className="text-muted-foreground">Pipes</dt>
        <dd>{data.procedure} · Operate dispatches</dd>
        <dt className="text-muted-foreground">Govern</dt>
        <dd>
          {data.grant} · {money(data.minor, data.currency)} of{" "}
          {money(data.limit, data.currency)} reserved
        </dd>
        <dt className="text-muted-foreground">Poggle</dt>
        <dd>
          {proof?.status ?? "Pending"}
          {proof?.reference && " · " + proof.reference}
        </dd>
      </dl>
      {proof?.expires != null && (
        <p className="text-xs text-muted-foreground">
          Evidence expires {new Date(proof.expires).toLocaleString()}
        </p>
      )}
      {proof?.status === "disputed" && (
        <p>Reopen this check before requesting new evidence.</p>
      )}
      {proof?.status === "unavailable" && (
        <p>Restore the verification connection and request fresh evidence.</p>
      )}
      {!online && <p role="status">Offline · Showing the last known state</p>}
      <details>
        <summary className="cursor-pointer py-1 font-medium">
          Space connections
        </summary>
        <div className="divide-y">
          {data.links.map((link) => (
            <Connection
              key={
                data.spaceId +
                ":" +
                link.provider +
                ":" +
                link.revision +
                ":" +
                link.status +
                ":" +
                data.owner
              }
              link={link}
              data={data}
              online={online}
            />
          ))}
        </div>
      </details>
    </section>
  );
}
