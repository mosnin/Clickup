"use client";

import Link from "next/link";
import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery } from "convex/react";
import { ArrowLeft, CheckmarkCircle, CircleDashes, Dismiss, DismissCircle, Warning } from "@/components/jiggicons";
import { api } from "@convex/_generated/api";
import type { Doc, Id } from "@convex/_generated/dataModel";
import { cn } from "@/lib/utils";
import { timeAgo } from "@/lib/time";
import { eventLabel } from "@/lib/event-labels";
import { agentPresence } from "@/lib/agent-presence";
import { useToast } from "@/components/toast";
import { errorMessage } from "@/lib/errors";
import { userSpacesFromTree } from "@/lib/user-spaces";
import { InlineCreate } from "@/components/dashboard/inline-create";
import { PageHeader } from "@/components/dashboard/page-header";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Picker } from "@/components/ui/picker";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  AnimatedBar,
  AnimatedNumber,
  Stagger,
  StaggerItem,
} from "@/components/motion";
import { AgentMark, agentOrbState } from "@/components/agent-orb/agent-mark";
import { AgentColorPicker } from "@/components/agent-orb/agent-face";
import { orbSeed } from "@/components/agent-orb/palette";
import { AgentRooms } from "@/components/chat/bridge";

// Per-agent drill-down: live status, governance controls (role, budget,
// notify URL), run history, current claims/assignments, and the agent's
// own event trail.

export function AgentDetail({ agentId }: { agentId: string }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);
  const detail = useQuery(api.agents.detail, {
    agentId: agentId as Id<"agents">,
  });
  const stats = useQuery(api.agents.stats, {
    agentId: agentId as Id<"agents">,
  });

  if (detail === undefined) {
    // Shaped like the loaded page: breadcrumb, header, stat tiles, panel.
    return (
      <div className="space-y-6">
        <div className="h-4 w-20 animate-pulse rounded-full bg-muted" />
        <div className="flex items-center gap-3">
          <div className="size-10 animate-pulse rounded-full bg-muted" />
          <div className="h-7 w-48 animate-pulse rounded-full bg-muted" />
        </div>
        <div className="grid grid-cols-3 gap-3 sm:grid-cols-6">
          {[0, 1, 2, 3, 4, 5].map((i) => (
            <div
              key={i}
              className="h-16 animate-pulse rounded-2xl bg-muted/30"
            />
          ))}
        </div>
        <div className="h-40 animate-pulse rounded-2xl bg-muted/30" />
      </div>
    );
  }
  if (detail === null) {
    return (
      <div className="rounded-2xl bg-muted/30 p-10 text-center">
        <p className="text-sm text-muted-foreground">
          This agent doesn&apos;t exist or you don&apos;t have access.
        </p>
        <Link
          href="/dashboard/agents"
          className="mt-3 inline-block text-sm font-medium text-brand-600 hover:underline"
        >
          Back to Agents
        </Link>
      </div>
    );
  }

  const {
    agent,
    runs,
    usageToday,
    usageLimit,
    spendTodayUsd,
    spendLimitUsd,
    events,
    deliveries,
    claimed,
    assigned,
    canManage,
    hasNotifySecret,
  } = detail;
  const presence = agentPresence(agent, now);
  const statusLabel =
    presence.state === "recently_seen" || presence.state === "offline"
      ? `Seen ${timeAgo(agent.lastSeenAt!)}`
      : presence.label;

  return (
    <div className="space-y-6">
      <Link
        href="/dashboard/agents"
        className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"
      >
        <ArrowLeft className="size-4" /> Agents
      </Link>

      <PageHeader
        eyebrow={"Agent"}
        description={agent.description || undefined}
        title={agent.name}
        context={
          <>
            <Badge
              variant="secondary"
              className={cn(
                "gap-1.5 uppercase tracking-wider",
                presence.online &&
                  "bg-pastel-green text-foreground dark:text-neutral-900",
              )}
              title={presence.detail}
            >
              {statusLabel}
            </Badge>
            <Badge variant="outline" className="uppercase tracking-wider">
              {(agent.role ?? "member") === "readonly" ? "Read-only" : "Member"}
            </Badge>
          </>
        }
      />

      <header className="flex items-start gap-3">
        <AgentFaceControl agent={agent} canManage={canManage} />
        <div className="min-w-0 flex-1">
          {agent.description && (
            <p className="text-sm text-muted-foreground">
              {agent.description}
            </p>
          )}
          {agent.statusText && (
            <p className="mt-2 inline-block rounded-2xl bg-muted/50 px-3 py-1.5 text-sm">
              <span className="font-medium">
                {presence.online ? "Now:" : "Last status:"}
              </span>{" "}
              {agent.statusText}
            </p>
          )}
          {/* C12: the Chat half of "what is this agent doing". Read live from
              the room turns rather than stored on the agent, and absent when
              there is nothing happening. */}
          <AgentRooms agentId={agent._id} />
        </div>
      </header>

      <ConnectionDiagnostics agent={agent} presenceDetail={presence.detail} />

      <WakeDeliveryDiagnostics deliveries={deliveries} />

      {stats && <StatsRow stats={stats} />}

      {canManage ? (
        <GovernancePanel
          agent={agent}
          usageToday={usageToday}
          usageLimit={usageLimit}
          spendTodayUsd={spendTodayUsd}
          spendLimitUsd={spendLimitUsd}
          hasNotifySecret={hasNotifySecret}
        />
      ) : (
        <section className="rounded-2xl panel p-4">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
            Governance
          </h2>
          <p className="mt-2 text-sm text-muted-foreground">
            Workspace owners and admins manage this agent&apos;s role, limits,
            credentials, and runtime connection.
          </p>
        </section>
      )}

      <div className="grid gap-6 lg:grid-cols-2">
        <section>
          <h2 className="mb-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
            Working on ({claimed.length} claimed · {assigned.length} assigned)
          </h2>
          <ul className="space-y-1">
            {[...new Map(
              [...claimed, ...assigned].map((t) => [t.taskId, t]),
            ).values()].map((t) => (
              <li key={t.taskId}>
                <Link
                  href={`/dashboard/l/${t.listId}/t/${t.taskId}`}
                  className="lift block truncate rounded-2xl panel px-3 py-2 text-sm"
                >
                  {t.title}
                  {claimed.some((c) => c.taskId === t.taskId) && (
                    <span className="ml-2 text-xs text-amber-600">
                      claimed
                    </span>
                  )}
                </Link>
              </li>
            ))}
            {claimed.length === 0 && assigned.length === 0 && (
              <li className="rounded-2xl panel p-4 text-center text-sm text-muted-foreground">
                No open work assigned.
              </li>
            )}
          </ul>
        </section>

        <section>
          <h2 className="mb-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
            Recent runs
          </h2>
          {runs.length > 0 ? (
            <Card className="gap-0 overflow-hidden rounded-2xl py-0">
              <CardContent className="px-0 py-0">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Status</TableHead>
                    <TableHead>Run</TableHead>
                    <TableHead>Started</TableHead>
                    <TableHead className="text-right">Cost</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {runs.map((run) => (
                    <RunRow key={run._id} run={run} />
                  ))}
                </TableBody>
              </Table>
              </CardContent>
            </Card>
          ) : (
            <Card className="rounded-2xl p-6 text-center text-sm text-muted-foreground">
              No work sessions yet. They&apos;ll appear here once this agent
              starts working on tasks.
            </Card>
          )}
        </section>
      </div>

      <section>
        <h2 className="mb-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
          Recent activity
        </h2>
        <ul className="space-y-1">
          {events.map((e) => (
            <li
              key={e._id}
              className="flex items-baseline gap-2 rounded-2xl panel px-3 py-1.5 text-sm"
            >
              <span className="min-w-0 flex-1 truncate">
                <span className="text-muted-foreground">
                  {eventLabel(e.type)}{" "}
                </span>
                <span className="font-medium">{e.entityTitle ?? ""}</span>
              </span>
              <span className="flex-shrink-0 text-xs text-muted-foreground">
                {timeAgo(e.createdAt)}
              </span>
            </li>
          ))}
          {events.length === 0 && (
            <li className="rounded-2xl panel p-4 text-center text-sm text-muted-foreground">
              Nothing yet.
            </li>
          )}
        </ul>
      </section>
    </div>
  );
}

function WakeDeliveryDiagnostics({
  deliveries,
}: {
  deliveries: Doc<"agentPingDeliveries">[];
}) {
  const failed = deliveries.filter((delivery) => delivery.status === "failed");
  const pending = deliveries.filter(
    (delivery) => delivery.status === "pending",
  );
  const pollRequired = deliveries.filter(
    (delivery) => delivery.status === "poll_required",
  );
  const delivered = deliveries.filter(
    (delivery) => delivery.status === "delivered",
  );
  const consumed = deliveries.filter(
    (delivery) => delivery.acknowledgedAt !== undefined,
  );
  const awaitingConsumption = delivered.filter(
    (delivery) => delivery.acknowledgedAt === undefined,
  );
  const sourceLabel = {
    execution_assignment: "Roadmap dispatch",
    task_assignment: "Task assignment",
    mention: "Mention",
    revision: "Revision request",
  stop: "Stop",
  effect_decided: "Approval decision",
  } as const;

  return (
    <Card className="gap-3 rounded-2xl p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
            Wake delivery
          </h2>
          <p className="mt-1 text-sm text-muted-foreground">
            Signed runtime notifications with recorded delivery receipts.
          </p>
        </div>
        <div className="flex gap-2">
          <Badge
            variant="secondary"
            className="bg-pastel-green text-foreground dark:text-neutral-900"
          >
            {consumed.length} consumed
          </Badge>
          {awaitingConsumption.length > 0 && (
            <Badge variant="outline">
              {awaitingConsumption.length} delivered
            </Badge>
          )}
          {pending.length > 0 && (
            <Badge variant="secondary">{pending.length} pending</Badge>
          )}
          {pollRequired.length > 0 && (
            <Badge variant="outline">{pollRequired.length} inbox-only</Badge>
          )}
          {failed.length > 0 && (
            <Badge variant="destructive">{failed.length} failed</Badge>
          )}
        </div>
      </div>
      {deliveries.length > 0 ? (
        <ul className="space-y-1">
          {deliveries.slice(0, 5).map((delivery) => (
            <li
              key={delivery._id}
              className="flex items-center gap-3 rounded-xl bg-muted/40 px-3 py-2 text-sm"
              title={delivery.lastError}
            >
              {delivery.acknowledgedAt !== undefined ? (
                <CheckmarkCircle animate="none" className="size-4 flex-none text-emerald-600" />
              ) : delivery.status === "delivered" ? (
                <CheckmarkCircle animate="none" className="size-4 flex-none text-sky-600" />
              ) : delivery.status === "failed" ? (
                <DismissCircle animate="none" className="size-4 flex-none text-destructive" />
              ) : (
                <CircleDashes animate="none" className="size-4 flex-none text-amber-600" />
              )}
              <span className="min-w-0 flex-1 truncate">
                {delivery.sourceKind
                  ? sourceLabel[delivery.sourceKind]
                  : delivery.executionAssignmentId
                    ? "Roadmap dispatch"
                    : "Agent notification"}
                <span className="ml-2 text-xs text-muted-foreground">
                  {delivery.type}
                </span>
              </span>
              <span className="flex-none text-xs text-muted-foreground">
                {delivery.acknowledgedAt !== undefined
                  ? "consumed · "
                  : delivery.status === "delivered"
                    ? "delivered · "
                    : delivery.status === "poll_required"
                      ? "inbox · "
                    : ""}
                {delivery.attempts}{" "}
                {delivery.attempts === 1 ? "attempt" : "attempts"} ·{" "}
                {timeAgo(delivery.createdAt)}
              </span>
            </li>
          ))}
        </ul>
      ) : (
        <div className="rounded-xl bg-muted/40 px-3 py-4 text-center text-sm text-muted-foreground">
          No direct wake notifications have been requested yet.
        </div>
      )}
    </Card>
  );
}

function ConnectionDiagnostics({
  agent,
  presenceDetail,
}: {
  agent: Doc<"agents">;
  presenceDetail: string;
}) {
  const signals = [
    {
      label: "MCP authentication",
      value: agent.lastConnectedAt
        ? timeAgo(agent.lastConnectedAt)
        : agent.lastSeenAt
          ? "No source data yet"
          : "Never",
    },
    {
      label: "Explicit heartbeat",
      value: agent.lastHeartbeatAt
        ? timeAgo(agent.lastHeartbeatAt)
        : "Never",
    },
    {
      label: "Any agent activity",
      value: agent.lastSeenAt ? timeAgo(agent.lastSeenAt) : "Never",
    },
  ];

  return (
    <Card className="gap-3 rounded-2xl p-4">
      <div>
        <h2 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
          Connection diagnostics
        </h2>
        <p className="mt-1 text-sm">{presenceDetail}</p>
      </div>
      <dl className="grid gap-2 sm:grid-cols-3">
        {signals.map((signal) => (
          <div key={signal.label} className="rounded-xl bg-muted/40 px-3 py-2">
            <dt className="text-tiny text-muted-foreground">
              {signal.label}
            </dt>
            <dd className="mt-0.5 text-sm font-medium">{signal.value}</dd>
          </div>
        ))}
      </dl>
    </Card>
  );
}

function fmtMs(ms: number | null): string {
  if (ms === null) return "-";
  const m = Math.round(ms / 60000);
  if (m < 60) return `${m}m`;
  return `${Math.round(m / 6) / 10}h`;
}

// Last-7-days analytics: is this agent actually productive?
function StatsRow({
  stats,
}: {
  stats: NonNullable<
    ReturnType<typeof useQuery<typeof api.agents.stats>>
  >;
}) {
  // Pure integer counts get the springy AnimatedNumber count-up; the rest
  // (combined "ok/failed", formatted durations, currency) are pre-formatted
  // strings and render as plain text via the same component.
  const tiles: { label: string; value: number | string }[] = [
    { label: "Completed · 7d", value: stats.completed7d },
    { label: "Created · 7d", value: stats.created7d },
    { label: "Comments · 7d", value: stats.comments7d },
    {
      label: "Runs · 7d",
      value: `${stats.runsSucceeded7d} ok / ${stats.runsFailed7d} failed`,
    },
    { label: "Avg run", value: fmtMs(stats.avgRunMs) },
    { label: "Time logged · 7d", value: fmtMs(stats.timeLoggedMs7d) },
    ...(stats.costUsd7d > 0
      ? [{ label: "Cost · 7d", value: `$${stats.costUsd7d}` }]
      : []),
  ];
  return (
    <Stagger className="grid grid-cols-3 gap-3 sm:grid-cols-6">
      {tiles.map((t) => (
        <StaggerItem key={t.label}>
          <Card className="gap-1 rounded-2xl p-3 text-center">
            <p className="text-lg font-bold tracking-tight">
              <AnimatedNumber value={t.value} />
            </p>
            <p className="mt-0.5 text-micro uppercase tracking-wider text-muted-foreground">
              {t.label}
            </p>
          </Card>
        </StaggerItem>
      ))}
    </Stagger>
  );
}

// Lists in the agent's own scope (its personal space, or its workspace) —
// sourced the same way BillingTab sources scopes: off the current viewer's
// sidebar.tree, since managing an agent already implies access to its scope.
function useScopeLists(agent: Doc<"agents">) {
  const tree = useQuery(api.sidebar.tree, {});
  return useMemo(() => {
    if (!tree) return [];
    function flatten(
      space: { lists: Doc<"lists">[]; projects: { lists: Doc<"lists">[] }[] } | null,
    ): Doc<"lists">[] {
      if (!space) return [];
      return [...space.lists, ...space.projects.flatMap((f) => f.lists)];
    }
    if (agent.parentType === "user") {
      return userSpacesFromTree(tree).flatMap((space) => flatten(space));
    }
    const ws = tree.workspaces.find((w) => w._id === agent.parentId);
    if (!ws) return [];
    return ws.spaces.flatMap((s) => flatten(s));
  }, [tree, agent.parentType, agent.parentId]);
}

function GovernancePanel({
  agent,
  usageToday,
  usageLimit,
  spendTodayUsd,
  spendLimitUsd,
  hasNotifySecret,
}: {
  agent: Doc<"agents">;
  usageToday: number;
  usageLimit: number;
  spendTodayUsd: number;
  /** null = uncapped, which is a real state and not the same as zero. */
  spendLimitUsd: number | null;
  hasNotifySecret: boolean;
}) {
  const update = useMutation(api.agents.update);
  const requestStop = useMutation(api.agents.requestStop);
  const clearStop = useMutation(api.agents.clearStop);
  const [stopping, setStopping] = useState(false);
  const { toast } = useToast();
  const [limitDraft, setLimitDraft] = useState(String(usageLimit));
  const [spendDraft, setSpendDraft] = useState(
    spendLimitUsd === null ? "" : String(spendLimitUsd),
  );
  const [notifyDraft, setNotifyDraft] = useState(agent.notifyUrl ?? "");
  const [capabilitiesDraft, setCapabilitiesDraft] = useState(
    (agent.capabilities ?? []).join(", "),
  );
  const [concurrencyDraft, setConcurrencyDraft] = useState(
    String(agent.maxConcurrentTasks ?? 1),
  );
  // The stored secret is never rendered back — like API keys, it's write-only
  // from the UI. An empty field means "unchanged"; typing replaces it.
  const [secretDraft, setSecretDraft] = useState("");
  const usagePct = Math.min(100, Math.round((usageToday / usageLimit) * 100));
  const scopeLists = useScopeLists(agent);
  const listNameById = useMemo(
    () => new Map(scopeLists.map((l) => [l._id as string, l.name])),
    [scopeLists],
  );
  const allowedListIds = agent.allowedListIds ?? [];
  const isMember = (agent.role ?? "member") === "member";

  // Blur-saving fields confirm themselves — silence reads as "did that
  // stick?".
  async function save(patch: Parameters<typeof update>[0], label: string) {
    try {
      await update(patch);
      toast(`${label} saved`);
    } catch {
      toast(`Couldn't save ${label.toLowerCase()}`, { kind: "error" });
    }
  }

  const stopped = agent.stopRequestedAt !== undefined;

  return (
    <section className="rounded-2xl panel p-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
          Governance
        </h2>
        {/* The control somebody reaches for when a fleet is going wrong. It
            sits at the top of governance rather than buried among the
            budgets, because the whole point of a stop is that you can find
            it while something is going wrong. */}
        {stopped ? (
          <Button
            size="sm"
            variant="outline"
            className="rounded-full"
            onClick={() => {
              void clearStop({ agentId: agent._id })
                .then(() => toast("Back to work"))
                .catch((e) =>
                  toast(errorMessage(e, "Couldn't clear the stop"), {
                    kind: "error",
                  }),
                );
            }}
          >
            Let it work again
          </Button>
        ) : (
          <Button
            size="sm"
            variant="outline"
            className="rounded-full text-danger"
            onClick={() => setStopping(true)}
          >
            Stop now
          </Button>
        )}
      </div>
      {stopped && (
        <p className="mt-2 rounded-xl bg-muted/50 px-3 py-2 text-sm">
          <span className="font-medium">Stopped.</span>{" "}
          {agent.stopReason ?? "No reason given."}{" "}
          <span className="text-muted-foreground">
            It can still report where it got to; it cannot change anything.
          </span>
        </p>
      )}
      {stopping && (
        <div className="mt-2">
          {/* A reason is required, and it travels to the agent — "stopped"
              with no cause is the message that makes people distrust their
              own controls. */}
          <InlineCreate
            placeholder="Why are you stopping it?"
            onCancel={() => setStopping(false)}
            onSubmit={async (reason) => {
              try {
                const { released } = await requestStop({
                  agentId: agent._id,
                  reason,
                });
                setStopping(false);
                toast(
                  released > 0
                    ? `Stopped · ${released} task${released === 1 ? "" : "s"} released`
                    : "Stopped",
                );
              } catch (e) {
                setStopping(false);
                toast(errorMessage(e, "Couldn't stop this agent"), {
                  kind: "error",
                });
              }
            }}
          />
        </div>
      )}
      <div className="mt-3 grid gap-4 sm:grid-cols-3">
        <label className="block">
          <span className="mb-1 block text-xs font-semibold uppercase tracking-wider text-muted-foreground">
            Role
          </span>
          <select
            value={agent.role ?? "member"}
            onChange={(e) =>
              save(
                {
                  agentId: agent._id,
                  role: e.currentTarget.value as "member" | "readonly",
                },
                "Role",
              )
            }
            className="w-full rounded-full bg-background px-3 py-1.5 text-sm"
          >
            <option value="member">Member (read + write)</option>
            <option value="readonly">Read-only (no mutations)</option>
          </select>
        </label>

        <label className="block">
          <span className="mb-1 block text-xs font-semibold uppercase tracking-wider text-muted-foreground">
            Daily action budget
          </span>
          <div className="flex items-center gap-2">
            <input
              type="number"
              min={1}
              value={limitDraft}
              onChange={(e) => setLimitDraft(e.currentTarget.value)}
              onBlur={() => {
                const trimmed = limitDraft.trim();
                if (trimmed === "") {
                  if (agent.dailyActionLimit !== undefined) {
                    save(
                      { agentId: agent._id, dailyActionLimit: null },
                      "Daily budget",
                    );
                  }
                  return;
                }
                const n = parseInt(trimmed, 10);
                if (Number.isFinite(n) && n > 0 && n !== usageLimit) {
                  save(
                    { agentId: agent._id, dailyActionLimit: n },
                    "Daily budget",
                  );
                }
              }}
              className="w-28 rounded-full bg-background px-3 py-1.5 text-sm"
            />
            <span className="text-xs text-muted-foreground">
              {usageToday} used today ({usagePct}%)
            </span>
          </div>
          <AnimatedBar
            pct={usagePct}
            className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-muted"
            barClassName={cn(
              "h-full rounded-full",
              usagePct > 90 ? "bg-danger" : "bg-brand-600",
            )}
          />
        </label>

        {/* Money, beside the actions it was always shown without. The ceiling
            is a circuit breaker: cost is known when a run ends, so crossing
            it stops the NEXT action rather than the one that crossed. */}
        <label className="block">
          <span className="mb-1 block text-xs font-semibold uppercase tracking-wider text-muted-foreground">
            Daily spend ceiling
          </span>
          <div className="flex items-center gap-2">
            <span className="text-sm text-muted-foreground">$</span>
            <input
              type="number"
              min={0}
              step="0.01"
              inputMode="decimal"
              placeholder="No limit"
              aria-label="Daily spend ceiling in dollars"
              value={spendDraft}
              onChange={(e) => setSpendDraft(e.currentTarget.value)}
              onBlur={() => {
                const trimmed = spendDraft.trim();
                if (trimmed === "") {
                  // Emptying the field means uncapped, and a ceiling nobody
                  // set must never halt a working fleet.
                  if (spendLimitUsd !== null) {
                    save(
                      { agentId: agent._id, dailySpendUsdLimit: null },
                      "Spend ceiling",
                    );
                  }
                  return;
                }
                const n = Number(trimmed);
                if (Number.isFinite(n) && n > 0 && n !== spendLimitUsd) {
                  save(
                    { agentId: agent._id, dailySpendUsdLimit: n },
                    "Spend ceiling",
                  );
                }
              }}
              className="w-28 rounded-full bg-background px-3 py-1.5 text-sm"
            />
            <span className="text-xs text-muted-foreground">
              ${spendTodayUsd.toFixed(2)} spent today
              {spendLimitUsd === null ? " · no limit" : ""}
            </span>
          </div>
          {spendLimitUsd !== null && (
            <AnimatedBar
              pct={Math.min(
                100,
                Math.round((spendTodayUsd / spendLimitUsd) * 100),
              )}
              className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-muted"
              barClassName={cn(
                "h-full rounded-full",
                spendTodayUsd >= spendLimitUsd ? "bg-danger" : "bg-brand-600",
              )}
            />
          )}
        </label>

        <div className="space-y-2">
          <label className="block">
            <span className="mb-1 block text-xs font-semibold uppercase tracking-wider text-muted-foreground">
              Notify URL (assignment/mention pings)
            </span>
            <input
              value={notifyDraft}
              onChange={(e) => setNotifyDraft(e.currentTarget.value)}
              onBlur={() => {
                if (notifyDraft !== (agent.notifyUrl ?? "")) {
                  save(
                    {
                      agentId: agent._id,
                      notifyUrl: notifyDraft.trim() || null,
                    },
                    "Notify URL",
                  );
                }
              }}
              placeholder="https://my-runtime.example.com/wake"
              className="w-full rounded-full bg-background px-3 py-1.5 text-sm"
            />
          </label>
          <label className="block">
            <span className="mb-1 block text-xs font-semibold uppercase tracking-wider text-muted-foreground">
              Ping signing secret (optional)
            </span>
            <input
              type="password"
              autoComplete="off"
              value={secretDraft}
              onChange={(e) => setSecretDraft(e.currentTarget.value)}
              onBlur={() => {
                if (secretDraft.trim()) {
                  save(
                    {
                      agentId: agent._id,
                      notifySecret: secretDraft.trim(),
                    },
                    "Signing secret",
                  );
                  setSecretDraft("");
                }
              }}
              placeholder={
                hasNotifySecret
                  ? "Secret set. Type to replace it."
                  : "Add a secret to sign pings"
              }
              className="w-full rounded-full bg-background px-3 py-1.5 text-sm"
            />
            {hasNotifySecret && (
              <button
                type="button"
                onClick={() =>
                  save(
                    { agentId: agent._id, notifySecret: null },
                    "Signing secret",
                  )
                }
                className="mt-1 text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
              >
                Remove secret
              </button>
            )}
          </label>
        </div>
      </div>

      {isMember && (
        <div className="mt-4 border-t border-border pt-4">
          <div className="mb-4 grid gap-4 sm:grid-cols-2">
            <label className="block">
              <span className="mb-1 block text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                Capabilities
              </span>
              <input
                value={capabilitiesDraft}
                onChange={(e) =>
                  setCapabilitiesDraft(e.currentTarget.value)
                }
                onBlur={() => {
                  const next = capabilitiesDraft
                    .split(",")
                    .map((value) => value.trim())
                    .filter(Boolean);
                  if (next.join(",") !== (agent.capabilities ?? []).join(",")) {
                    save(
                      { agentId: agent._id, capabilities: next },
                      "Capabilities",
                    );
                  }
                }}
                placeholder="typescript, backend, quality-assurance"
                className="w-full rounded-full bg-background px-3 py-1.5 text-sm"
              />
              <span className="mt-1 block text-xs text-muted-foreground">
                Only tasks whose complete requirement set matches can be
                claimed.
              </span>
            </label>
            <label className="block">
              <span className="mb-1 block text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                Concurrent work limit
              </span>
              <input
                type="number"
                min={1}
                max={20}
                value={concurrencyDraft}
                onChange={(e) =>
                  setConcurrencyDraft(e.currentTarget.value)
                }
                onBlur={() => {
                  const value = Number.parseInt(concurrencyDraft, 10);
                  if (
                    Number.isInteger(value) &&
                    value >= 1 &&
                    value <= 20 &&
                    value !== (agent.maxConcurrentTasks ?? 1)
                  ) {
                    save(
                      { agentId: agent._id, maxConcurrentTasks: value },
                      "Concurrent work limit",
                    );
                  }
                }}
                className="w-28 rounded-full bg-background px-3 py-1.5 text-sm"
              />
              <span className="mt-1 block text-xs text-muted-foreground">
                Hard ceiling used by dispatch planning.
              </span>
            </label>
          </div>
          <span className="mb-1 block text-xs font-semibold uppercase tracking-wider text-muted-foreground">
            Restricted to lists (optional)
          </span>
          <p className="mb-2 text-xs text-muted-foreground">
            Leave empty for full access to every list in scope. When set,
            this agent can only read or write these lists — structure-level
            operations (create list/project) are refused entirely.
          </p>
          <div className="flex flex-wrap items-center gap-2">
            {allowedListIds.map((id) => (
              <Badge
                key={id}
                variant="outline"
                className="gap-1.5 py-1 pr-1 pl-3 text-sm font-normal"
              >
                {listNameById.get(id) ?? "List"}
                <button
                  type="button"
                  aria-label="Remove list restriction"
                  onClick={() => {
                    const next = allowedListIds.filter((l) => l !== id);
                    save(
                      {
                        agentId: agent._id,
                        // An empty array reads as "unrestricted" here, but
                        // the backend enforcement keys off `undefined` —
                        // sending [] would brick the agent's list access.
                        // Mirror the notifyUrl `|| null` pattern.
                        allowedListIds: next.length > 0 ? next : null,
                      },
                      "Restricted lists",
                    );
                  }}
                  className="tap-target text-muted-foreground hover:text-foreground"
                >
                  <Dismiss className="size-3" />
                </button>
              </Badge>
            ))}
            <Picker
              label="+ Add list…"
              dashed
              options={scopeLists
                .filter((l) => !allowedListIds.includes(l._id))
                .map((l) => ({ id: l._id as string, label: l.name }))}
              onSelect={(id) =>
                save(
                  {
                    agentId: agent._id,
                    allowedListIds: [...allowedListIds, id as Id<"lists">],
                  },
                  "Restricted lists",
                )
              }
            />
          </div>
          {allowedListIds.length === 0 && (
            <p className="mt-1 text-xs text-muted-foreground">
              Unrestricted — can access every list in scope.
            </p>
          )}
        </div>
      )}
    </section>
  );
}

const RUN_ICON = {
  running: CircleDashes,
  succeeded: CheckmarkCircle,
  failed: DismissCircle,
  abandoned: Warning,
} as const;

const RUN_COLOR = {
  running: "text-blue-500",
  succeeded: "text-emerald-600",
  failed: "text-red-600",
  abandoned: "text-amber-600",
} as const;

function RunRow({ run }: { run: Doc<"agentRuns"> }) {
  const Icon = RUN_ICON[run.status];
  const listId = useQuery(
    api.tasks.resolveListId,
    run.taskId ? { taskId: run.taskId } : "skip",
  );
  return (
    <TableRow>
      <TableCell className="align-top">
        <span
          className={cn(
            "inline-flex items-center gap-1.5 text-xs font-medium",
            RUN_COLOR[run.status],
          )}
        >
          <Icon animate="none" className="size-3.5 flex-shrink-0" aria-hidden />
          {run.status}
        </span>
      </TableCell>
      <TableCell className="max-w-xs whitespace-normal align-top">
        <p className="truncate font-medium">{run.title}</p>
        {(run.summary || run.error) && (
          <p
            className={cn(
              "mt-1 text-xs",
              run.error ? "text-red-600" : "text-muted-foreground",
            )}
          >
            {run.error ?? run.summary}
          </p>
        )}
        {(run.links?.length ?? 0) > 0 && (
          <ul className="mt-1 space-y-0.5">
            {run.links!.map((l) => (
              <li key={l}>
                <a
                  href={l}
                  target="_blank"
                  rel="noreferrer"
                  className="break-all text-xs text-brand-600 hover:underline"
                >
                  {l}
                </a>
              </li>
            ))}
          </ul>
        )}
        {run.taskId && listId && (
          <Link
            href={`/dashboard/l/${listId}/t/${run.taskId}`}
            className="mt-0.5 block text-xs text-brand-600 hover:underline"
          >
            View task
          </Link>
        )}
      </TableCell>
      <TableCell className="align-top text-xs text-muted-foreground">
        {timeAgo(run.startedAt)}
      </TableCell>
      <TableCell className="align-top text-right text-xs text-muted-foreground">
        {run.tokensUsed !== undefined && `${run.tokensUsed} tok`}
        {run.tokensUsed !== undefined && run.costUsd !== undefined && " · "}
        {run.costUsd !== undefined && `$${run.costUsd}`}
        {run.tokensUsed === undefined && run.costUsd === undefined && "-"}
      </TableCell>
    </TableRow>
  );
}

/**
 * The agent's face, which is also where its colour is changed: point at it,
 * pick a colour, see it land. No settings page; managers only.
 */
function AgentFaceControl({
  agent,
  canManage,
}: {
  agent: Doc<"agents">;
  canManage: boolean;
}) {
  const update = useMutation(api.agents.update);
  const { toast } = useToast();
  const [open, setOpen] = useState(false);
  const face = (
    <AgentMark
      id={agent._id}
      admetosAgentId={agent.admetosAgentId}
      color={agent.orbColor}
      state={agentOrbState(agent)}
      px={64}
    />
  );
  if (!canManage) return face;
  return (
    <div className="flex flex-col gap-2">
      <button
        type="button"
        aria-label="Change colour"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className="rounded-full focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
      >
        {face}
      </button>
      {open && (
        <AgentColorPicker
          seed={orbSeed({ id: agent._id, admetosAgentId: agent.admetosAgentId })}
          value={agent.orbColor}
          className="max-w-[16rem] text-foreground"
          onChange={(orbColor) => {
            void update({ agentId: agent._id, orbColor }).catch(() =>
              toast("Couldn't save the colour", { kind: "error" }),
            );
          }}
        />
      )}
    </div>
  );
}
