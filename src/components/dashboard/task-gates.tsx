"use client";

// The gates ahead of a task, in its state rail: what each one asks for, how
// far along it is, and the acts a person can take on it. Every state shown
// here is derived by src/lib/gate.ts on the server, the same function that
// refuses a move, so the rail and the refusal can never disagree.
//
// Absent when there is nothing ahead: most tasks have no gate, and an empty
// section for them would be chrome.

import { useState } from "react";
import { useMutation, useQuery } from "convex/react";
import { Checkmark, Circle, Dismiss, More, RadioButton } from "@/components/jiggicons";
import type { JiggiconComponent } from "jiggicons-react";
import { api } from "@convex/_generated/api";
import type { Id } from "@convex/_generated/dataModel";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useToast } from "@/components/toast";
import { useIdentity } from "@/lib/identity";
import { errorMessage } from "@/lib/errors";
import { cn } from "@/lib/utils";
import {
  EVIDENCE_VERIFICATION,
  VERDICT_LABEL,
  type CriterionState,
  type EvidenceKind,
  type Verdict,
} from "@/lib/gate";

type PublicGate = NonNullable<ReturnType<typeof useGates>>[number];
type PublicCriterion = PublicGate["criteria"][number];

function useGates(taskId: Id<"tasks">) {
  return useQuery(api.gates.forTask, { taskId });
}

export function TaskGates({ taskId }: { taskId: Id<"tasks"> }) {
  const gates = useGates(taskId);
  if (!gates || gates.length === 0) return null;
  return (
    <>
      {gates.map((g) => (
        <GateBlock key={g.statusId} taskId={taskId} gate={g} />
      ))}
    </>
  );
}

const STATE_GLYPH: Record<CriterionState, JiggiconComponent> = {
  verified: Checkmark,
  claimed: RadioButton,
  failed: Dismiss,
  stale: RadioButton,
  missing: Circle,
};

function criterionTag(c: PublicCriterion): string | null {
  if (c.state === "verified" && c.verifiedBy?.name) return `Verified by ${c.verifiedBy.name}`;
  if (c.state === "failed" && c.verifiedBy?.name) return `Rejected by ${c.verifiedBy.name}`;
  if (c.state === "claimed" && c.claimedBy?.name) return `Claimed by ${c.claimedBy.name}`;
  if (c.state === "stale") return "Out of date";
  if (c.kind === "approvals" && c.need > 1) return `${c.have} of ${c.need}`;
  return null;
}

function GateBlock({ taskId, gate }: { taskId: Id<"tasks">; gate: PublicGate }) {
  const statusId = gate.statusId as Id<"listStatuses">;
  const decided = gate.verdict !== null;
  const decision = gate.decision as { verdict: Verdict; byName?: string; note?: string } | null;

  return (
    <section aria-label={gate.title}>
      <div className="mb-2 flex items-baseline justify-between gap-2">
        <h2 className="truncate text-xs font-semibold uppercase tracking-wider text-muted-foreground">
          {gate.title}
        </h2>
        <span className="flex-shrink-0 text-xs text-muted-foreground">
          {decided ? `Into ${gate.statusName}` : `${gate.mustVerified} of ${gate.mustTotal}`}
        </span>
      </div>
      <ul className="space-y-1.5">
        {gate.criteria.map((c) => (
          <CriterionRow
            key={c.id}
            taskId={taskId}
            statusId={statusId}
            criterion={c}
            evidence={gate.evidence}
            open={!decided}
          />
        ))}
      </ul>
      {decided && decision && (
        <p className="mt-2 text-sm">
          <span className="font-medium">{VERDICT_LABEL[decision.verdict]}</span>
          {decision.byName && (
            <span className="text-muted-foreground"> · {decision.byName}</span>
          )}
          {decision.note && (
            <span className="mt-0.5 block text-xs text-muted-foreground">{decision.note}</span>
          )}
        </p>
      )}
      {/* A Hold, a Stop or a Rework is a person's call, so a person can change it. */}
      {gate.verdict !== "go" && (
        <Decide
          taskId={taskId}
          statusId={statusId}
          ready={gate.state === "ready"}
          external={gate.decider === "external"}
          statusName={gate.statusName}
        />
      )}
    </section>
  );
}

function CriterionRow({
  taskId,
  statusId,
  criterion: c,
  evidence,
  open,
}: {
  taskId: Id<"tasks">;
  statusId: Id<"listStatuses">;
  criterion: PublicCriterion;
  evidence: PublicGate["evidence"];
  open: boolean;
}) {
  const { user } = useIdentity();
  const vote = useMutation(api.gates.vote);
  const verify = useMutation(api.gates.verify);
  const { toast } = useToast();
  const Glyph = STATE_GLYPH[c.state];
  const tag = c.waived ? "Waived" : criterionTag(c);

  // The latest claim nobody has verified yet, if a person may verify it and
  // the person looking is not the one who made it.
  const verified = new Set(evidence.filter((e) => e.verifies).map((e) => e.verifies));
  const stale = new Set(evidence.filter((e) => e.invalidates).map((e) => e.invalidates));
  const pending = evidence
    .filter(
      (e) =>
        e.criterionId === c.id &&
        e.kind !== "approval" &&
        !e.verifies &&
        !verified.has(e.id) &&
        !stale.has(e.id),
    )
    .sort((a, b) => b.at - a.at)[0];
  const canVerify =
    open &&
    pending !== undefined &&
    EVIDENCE_VERIFICATION[pending.kind as EvidenceKind] === "person" &&
    pending.byId !== user?.id;
  const myVote = evidence.find(
    (e) => e.criterionId === c.id && e.kind === "approval" && e.byId === user?.id,
  );
  const canApprove = open && c.kind === "approvals" && c.state !== "verified" && !myVote;

  async function run(p: Promise<unknown>, done: string) {
    try {
      await p;
      toast(done);
    } catch (err) {
      toast(errorMessage(err, "Couldn't save that"), { kind: "error" });
    }
  }

  return (
    <li className="text-sm">
      <div className="flex items-start gap-2">
        <Glyph
          animate="none"
          aria-hidden
          className={cn(
            "mt-0.5 size-3.5 flex-shrink-0",
            c.state === "verified" ? "text-foreground" : "text-muted-foreground",
            c.state === "failed" && "text-destructive",
          )}
        />
        {/* Wraps rather than truncates: a criterion cut short is a rule nobody can read. */}
        <span className={cn("min-w-0 flex-1 break-words", !c.must && "text-muted-foreground")}>
          {c.label}
        </span>
        {tag && (
          <span className="ui-chip flex-shrink-0 rounded-full px-2 py-0.5 text-micro text-muted-foreground">
            {tag}
          </span>
        )}
      </div>
      {(canApprove || canVerify) && (
        <div className="mt-1.5 flex flex-wrap items-center gap-1.5 pl-5">
          {canApprove && (
            <Button
              size="xs"
              variant="outline"
              onClick={() =>
                run(vote({ taskId, statusId, criterionId: c.id, result: "pass" }), "Approved")
              }
            >
              Approve
            </Button>
          )}
          {canVerify && pending && (
            <>
              {pending.url && (
                <a
                  href={pending.url}
                  target="_blank"
                  rel="noreferrer"
                  className="truncate text-xs underline underline-offset-2"
                >
                  {pending.note ?? "Open"}
                </a>
              )}
              <Button
                size="xs"
                variant="outline"
                onClick={() =>
                  run(verify({ evidenceId: pending.id as Id<"gateEvidence">, result: "pass" }), "Verified")
                }
              >
                Verify
              </Button>
              <Button
                size="xs"
                variant="ghost"
                onClick={() =>
                  run(verify({ evidenceId: pending.id as Id<"gateEvidence">, result: "fail" }), "Rejected")
                }
              >
                Reject
              </Button>
            </>
          )}
        </div>
      )}
    </li>
  );
}

function Decide({
  taskId,
  statusId,
  ready,
  external,
  statusName,
}: {
  taskId: Id<"tasks">;
  statusId: Id<"listStatuses">;
  ready: boolean;
  external: boolean;
  statusName: string;
}) {
  const decide = useMutation(api.gates.decide);
  const { toast } = useToast();
  const [waiving, setWaiving] = useState(false);
  const [why, setWhy] = useState("");

  if (external) return null;

  async function go(verdict: Verdict, note?: string) {
    try {
      await decide({ taskId, statusId, verdict, note });
      toast(verdict === "go" ? `Moved to ${statusName}` : VERDICT_LABEL[verdict]);
      setWaiving(false);
      setWhy("");
    } catch (err) {
      toast(errorMessage(err, "Couldn't decide the gate"), { kind: "error" });
    }
  }

  if (waiving) {
    return (
      <form
        className="mt-3 flex items-center gap-1.5"
        onSubmit={(e) => {
          e.preventDefault();
          if (why.trim()) go("go", why);
        }}
      >
        <Input
          autoFocus
          value={why}
          onChange={(e) => setWhy(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape") setWaiving(false);
          }}
          placeholder="Why"
          aria-label="Why go past the unmet criteria"
          className="h-8 min-w-0 flex-1"
        />
        <Button type="submit" size="sm" disabled={!why.trim()}>
          Waive and go
        </Button>
      </form>
    );
  }

  return (
    <div className="mt-3 flex items-center gap-1.5">
      <Button
        size="sm"
        variant={ready ? "default" : "outline"}
        onClick={() => (ready ? go("go") : setWaiving(true))}
      >
        Go
      </Button>
      <Button size="sm" variant="outline" onClick={() => go("stop")}>
        Stop
      </Button>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button size="icon-sm" variant="ghost" aria-label="More verdicts">
            <More />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start">
          <DropdownMenuItem onSelect={() => go("hold")}>Hold</DropdownMenuItem>
          <DropdownMenuItem onSelect={() => go("rework")}>Rework</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}
