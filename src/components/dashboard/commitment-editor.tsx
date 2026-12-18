"use client";

import { useState, useRef, useEffect, type ReactNode } from "react";
import type { FunctionReturnType } from "convex/server";
import type { api } from "@convex/_generated/api";
import type { Doc } from "@convex/_generated/dataModel";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

type Editor = NonNullable<FunctionReturnType<typeof api.commitments.editor>>;
type Impact = FunctionReturnType<typeof api.commitments.preview>;
type Terms = Doc<"commitments">["terms"];
type Rule = Terms["requirements"][number];
type Props = {
  data: Editor;
  online: boolean;
  preview: (terms: Terms) => Promise<Impact>;
  save: (command: {
    terms: Terms;
    previewId: string;
    requestId: string;
    reason: string;
  }) => Promise<void>;
};
const day = 86400000;
const zone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
function localTime(ms: number) {
  const d = new Date(ms);
  return new Date(ms - d.getTimezoneOffset() * 60000)
    .toISOString()
    .slice(0, 16);
}
function requirement(task: Editor["tasks"][number], id: string): Rule {
  return {
    id,
    taskId: task.id,
    criterion: "",
    subjectRevision: "v1",
    evidence: "",
    reviewerId: "",
  };
}
function initial(data: Editor): Terms {
  if (data.terms) return data.terms;
  const task = data.tasks[0];
  const now = Date.now();
  return {
    ownerId: data.actor,
    objective: data.objective.slice(0, 1000),
    deadline:
      task.dueDate && task.dueDate > now
        ? task.dueDate
        : Math.ceil((now + 7 * day) / 60000) * 60000,
    timeZone: zone(),
    importance: "normal",
    budget: { minor: 0, currency: "USD" },
    horizonMs: day,
    constraints: [],
    requirements: [requirement(task, "first")],
  };
}
function reviewers(data: Editor, owner: string, r: Rule) {
  const task = data.tasks.find((t) => t.id === r.taskId);
  return data.people.filter(
    (p) =>
      p.id !== owner &&
      p.id !== data.creator &&
      !task?.assignees.includes(p.id),
  );
}
export function Choice({
  label,
  value,
  onChange,
  children,
  disabled,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  children: ReactNode;
  disabled?: boolean;
}) {
  return (
    <label className="grid min-w-0 gap-1.5">
      {label}
      <select
        className="h-10 w-full min-w-0 truncate rounded-md border border-input bg-background px-2 text-sm focus-visible:ring-2 focus-visible:ring-ring"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        disabled={disabled}
      >
        {children}
      </select>
    </label>
  );
}
function Field({
  label,
  value,
  set,
  limit = 500,
  singleLine = false,
  placeholder,
}: {
  label: string;
  value: string;
  set: (s: string) => void;
  limit?: number;
  singleLine?: boolean;
  placeholder?: string;
}) {
  return (
    <label className="grid min-w-0 gap-1.5">
      {label}
      {singleLine ? (
        <Input
          required
          maxLength={limit}
          value={value}
          placeholder={placeholder}
          onChange={(e) => set(e.target.value)}
        />
      ) : (
        <textarea
          className="min-h-10 w-full min-w-0 resize-y rounded-md border border-input bg-transparent px-3 py-2 text-base shadow-xs focus-visible:ring-2 focus-visible:ring-ring md:text-sm dark:bg-input/30 [field-sizing:content]"
          rows={2}
          required
          maxLength={limit}
          value={value}
          placeholder={placeholder}
          onChange={(e) => set(e.target.value)}
        />
      )}
    </label>
  );
}
function scale(currency: string) {
  return (
    10 **
    (new Intl.NumberFormat("en", {
      style: "currency",
      currency,
    }).resolvedOptions().maximumFractionDigits ?? 2)
  );
}
export function CommitmentEditor({ data, online, preview, save }: Props) {
  const [base] = useState(data);
  const [terms, set] = useState(() => initial(data));
  const [when, setWhen] = useState(() => localTime(terms.deadline));
  const [amount, setAmount] = useState(() =>
    String(terms.budget.minor / scale(terms.budget.currency)),
  );
  const [result, show] = useState<{
    terms: Terms;
    impact: Impact;
    requestId: string;
  } | null>(null);
  const [reason, setReason] = useState("");
  const [busy, wait] = useState(false);
  const [error, fail] = useState("");
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    const node = heading.current;
    if (node) {
      node.focus({ preventScroll: true });
      node.scrollIntoView?.({ block: "start" });
    }
  }, [result]);
  if (base.id !== data.id || base.revision !== data.revision)
    return (
      <p role="alert">
        This work changed. Close and reopen to review the latest revision.
      </p>
    );
  const update = (patch: Partial<Terms>) => set({ ...terms, ...patch });
  const rules = terms.requirements;
  const controls = {
    type: "button" as const,
    variant: "outline" as const,
    size: "sm" as const,
  };
  if (result) {
    const { terms: draft, impact, requestId } = result;
    const blocked =
      busy ||
      !online ||
      !impact.canSave ||
      !data.enabled ||
      !data.canEdit ||
      !!(base.id && !reason.trim());
    return (
      <div className="space-y-4">
        <h3
          className="scroll-mt-4 text-xs font-medium uppercase tracking-wider text-muted-foreground"
          ref={heading}
          tabIndex={-1}
        >
          Impact preview · Unsaved
        </h3>
        <Summary data={data} terms={draft} impact={impact} />
        {base.id && impact.canSave && (
          <Field label="Reason for change" value={reason} set={setReason} />
        )}
        {error && <p role="alert">{error}</p>}
        <div className="flex flex-wrap gap-3">
          <Button
            variant="outline"
            disabled={busy}
            onClick={() => {
              show(null);
              fail("");
            }}
          >
            Edit draft
          </Button>
          <Button
            disabled={blocked}
            onClick={async () => {
              if (blocked) return;
              wait(true);
              fail("");
              try {
                await save({
                  terms: draft,
                  previewId: impact.previewId,
                  requestId,
                  reason: reason.trim(),
                });
              } catch {
                fail(
                  "Save could not be confirmed. Check the current work and preview again.",
                );
              } finally {
                wait(false);
              }
            }}
          >
            {busy ? "Saving…" : "Save commitment"}
          </Button>
        </div>
      </div>
    );
  }
  return (
    <form
      onSubmit={async (e) => {
        e.preventDefault();
        if (!online || busy) return;
        const deadline =
          when === localTime(terms.deadline)
            ? terms.deadline
            : new Date(when).getTime();
        if (!(deadline > Date.now()) || localTime(deadline) !== when) {
          fail("Choose a valid future time in your local time zone.");
          return;
        }
        const factor = scale(terms.budget.currency);
        const minor = Math.round(Number(amount) * factor);
        if (
          !amount ||
          minor < 0 ||
          !Number.isSafeInteger(minor) ||
          minor / factor !== Number(amount)
        ) {
          fail("Check the budget and currency precision.");
          return;
        }
        const draft = {
          ...terms,
          deadline,
          timeZone: deadline === terms.deadline ? terms.timeZone : zone(),
          budget: { ...terms.budget, minor },
          requirements: rules.map((r) =>
            reviewers(data, terms.ownerId, r).some((p) => p.id === r.reviewerId)
              ? r
              : { ...r, reviewerId: "" },
          ),
        };
        if (
          !terms.objective.trim() ||
          rules.some(
            (r) =>
              ![r.criterion, r.subjectRevision, r.evidence].every((s) =>
                s.trim(),
              ),
          )
        ) {
          fail(
            "Complete the objective, review criteria, versions and evidence.",
          );
          return;
        }
        fail("");
        wait(true);
        try {
          show({
            terms: draft,
            impact: await preview(draft),
            requestId: crypto.randomUUID(),
          });
        } catch {
          fail(
            "Preview unavailable. Check the owner, tasks and reviewers, then reopen if the revision changed.",
          );
        } finally {
          wait(false);
        }
      }}
    >
      <fieldset disabled={busy} className="min-w-0 space-y-4">
        <div className="space-y-1">
          <h3 ref={heading} tabIndex={-1} className="font-semibold">
            {data.title}
          </h3>
          <p className="text-muted-foreground">
            {data.revision ? "Editing revision " + data.revision : "Draft"} ·{" "}
            {data.enabled && data.canEdit
              ? "Nothing changes until you save."
              : "Preview only. Saving is unavailable."}
          </p>
          {data.partial && (
            <p role="status">
              Showing a limited selection of tasks and people. Open a task
              directly if needed.
            </p>
          )}
        </div>
        <Field
          label="Objective"
          limit={1000}
          value={terms.objective}
          set={(objective) => update({ objective })}
        />
        <div className="grid min-w-0 gap-3 sm:grid-cols-2">
          <Choice
            label="Owner"
            value={terms.ownerId}
            disabled={!data.canAssign}
            onChange={(ownerId) => update({ ownerId })}
          >
            {!data.people.some((p) => p.id === terms.ownerId) && (
              <option value={terms.ownerId}>Unavailable</option>
            )}
            {data.people.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </Choice>
          <label className="grid min-w-0 gap-1.5">
            Budget · {terms.budget.currency}
            <Input
              required
              type="number"
              min="0"
              step={1 / scale(terms.budget.currency)}
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
            />
          </label>
        </div>
        <label className="grid min-w-0 gap-1.5">
          Deadline · {zone()}
          <Input
            required
            type="datetime-local"
            value={when}
            onChange={(e) => setWhen(e.target.value)}
          />
        </label>
        <Choice
          label="Measure outcome after acceptance"
          value={String(terms.horizonMs)}
          onChange={(s) => update({ horizonMs: Number(s) })}
        >
          {[
            ...new Set([
              3600000,
              day,
              7 * day,
              30 * day,
              base.terms?.horizonMs ?? day,
            ]),
          ].map((ms) => (
            <option key={ms} value={ms}>
              {ms % day === 0
                ? ms / day + " day" + (ms === day ? "" : "s")
                : ms === 3600000
                  ? "1 hour"
                  : ms / 3600000 + " hours"}
            </option>
          ))}
        </Choice>
        {terms.constraints.length > 0 && (
          <p>Constraints · {terms.constraints.join(" · ")}</p>
        )}
        <div className="border-t pt-4">
          <h3 className="font-semibold">What counts as done?</h3>
          <p className="mt-1 text-muted-foreground">
            Choose a reviewer outside the task team, creator and owner. You can
            preview without one.
          </p>
        </div>
        {rules.map((r, i) => {
          const change = (patch: Partial<Rule>) =>
            update({
              requirements: rules.map((item) =>
                item.id === r.id ? { ...item, ...patch } : item,
              ),
            });
          const people = reviewers(data, terms.ownerId, r);
          const valid = data.tasks.some((t) => t.id === r.taskId);
          return (
            <fieldset
              key={r.id}
              className="min-w-0 space-y-3 rounded-xl border p-4"
            >
              <legend className="px-1 font-medium">Review {i + 1}</legend>
              {(data.tasks.length > 1 || !valid) && (
                <Choice
                  label="Task"
                  value={r.taskId}
                  onChange={(id) => {
                    const task = data.tasks.find((t) => t.id === id);
                    if (task) change({ taskId: task.id, reviewerId: "" });
                  }}
                >
                  {!valid && <option value={r.taskId}>Task unavailable</option>}
                  {data.tasks.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.title}
                    </option>
                  ))}
                </Choice>
              )}
              <Field
                label="Acceptance criterion"
                placeholder="Every invoice reconciles"
                value={r.criterion}
                set={(criterion) => change({ criterion })}
              />
              <div className="grid min-w-0 gap-3 sm:grid-cols-2">
                <Field
                  label="Required evidence"
                  placeholder="Signed reconciliation"
                  value={r.evidence}
                  set={(evidence) => change({ evidence })}
                />
                <Field
                  label="Work version"
                  singleLine
                  value={r.subjectRevision}
                  limit={200}
                  set={(subjectRevision) => change({ subjectRevision })}
                />
              </div>
              <Choice
                label="Independent reviewer"
                value={
                  people.some((p) => p.id === r.reviewerId) ? r.reviewerId : ""
                }
                onChange={(reviewerId) => change({ reviewerId })}
              >
                <option value="">
                  {people.length
                    ? "Choose later"
                    : "No eligible reviewer shown"}
                </option>
                {people.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </Choice>
              {rules.length > 1 && (
                <Button
                  {...controls}
                  onClick={() =>
                    update({ requirements: rules.filter((x) => x.id !== r.id) })
                  }
                >
                  Remove review {i + 1}
                </Button>
              )}
            </fieldset>
          );
        })}
        {error && <p role="alert">{error}</p>}
        <div className="flex flex-wrap items-center gap-3">
          <Button
            {...controls}
            disabled={rules.length >= 24}
            onClick={() =>
              update({
                requirements: [
                  ...rules,
                  requirement(data.tasks[0], crypto.randomUUID()),
                ],
              })
            }
          >
            Add review
          </Button>
          <Button type="submit" disabled={!online || busy}>
            {busy ? "Checking…" : "Preview impact"}
          </Button>
        </div>
      </fieldset>
    </form>
  );
}

function Summary({
  terms,
  data,
  impact,
}: {
  terms: Terms;
  data: Editor;
  impact: Impact;
}) {
  const date = (ms: number) =>
    new Date(ms).toLocaleString(undefined, { timeZoneName: "short" });
  const money = (b: Terms["budget"]) =>
    new Intl.NumberFormat(undefined, {
      style: "currency",
      currency: b.currency,
    }).format(b.minor / scale(b.currency));
  const owner =
    data.people.find((p) => p.id === terms.ownerId)?.name ??
    "Owner unavailable";
  const labels: Record<string, string> = {
    new: "New review",
    retained: "Pass retained",
    recheck: "Review again",
    removed: "Removed",
    unverified: "No current pass",
  };
  return (
    <div className="space-y-4">
      <div role="status">
        <h3 className="mt-1 text-lg font-semibold">{terms.objective}</h3>
        <p>
          {owner} · {terms.importance === "protected" ? "Protected" : "Normal"}{" "}
          priority
        </p>
      </div>
      <dl className="space-y-3 rounded-xl bg-muted p-4">
        <div>
          <dt className="text-muted-foreground">Deadline</dt>
          <dd>
            {impact.previousDeadline &&
              impact.previousDeadline !== terms.deadline && (
                <span className="block line-through">
                  {date(impact.previousDeadline)}
                </span>
              )}
            {date(terms.deadline)}
          </dd>
        </div>
        <div>
          <dt className="text-muted-foreground">Budget</dt>
          <dd>
            {impact.previousBudget &&
              impact.previousBudget.minor !== terms.budget.minor && (
                <span className="mr-2 line-through">
                  {money(impact.previousBudget)}
                </span>
              )}
            {money(terms.budget)}
          </dd>
        </div>
        <div>
          <dt className="text-muted-foreground">Outcome window</dt>
          <dd>
            {terms.horizonMs / 3600000}{" "}
            {terms.horizonMs === 3600000 ? "hour" : "hours"} after acceptance
          </dd>
        </div>
        <div>
          <dt className="text-muted-foreground">Linked tasks</dt>
          <dd>
            {impact.lateTasks} due later · {impact.heldTasks} on hold
          </dd>
        </div>
      </dl>
      <p className="text-muted-foreground">
        Task dates stay unchanged. Capacity has not been checked or reserved.
      </p>
      <section>
        <h4 className="font-semibold">Review impact</h4>
        <ul className="divide-y">
          {impact.impact.map((item) => {
            const rule = terms.requirements.find((r) => r.id === item.id);
            const reviewer = data.people.find((p) => p.id === rule?.reviewerId);
            const prior = data.terms?.requirements.find(
              (r) => r.id === item.id,
            );
            const changes =
              prior && rule
                ? [
                    prior.taskId !== rule.taskId ? "task" : "",
                    prior.criterion !== rule.criterion ? "criterion" : "",
                    prior.evidence !== rule.evidence ? "evidence" : "",
                    prior.reviewerId !== rule.reviewerId ? "reviewer" : "",
                    prior.subjectRevision !== rule.subjectRevision
                      ? "version from " +
                        prior.subjectRevision +
                        " to " +
                        rule.subjectRevision
                      : "",
                  ].filter(Boolean)
                : [];
            return (
              <li key={item.id} className="py-3">
                <p className="font-medium">
                  {labels[item.change]} · {item.criterion}
                </p>
                {changes.length > 0 && (
                  <p className="mt-1">Changed {changes.join(", ")}</p>
                )}
                {rule && (
                  <p className="mt-1 text-muted-foreground">
                    {rule.evidence} · {rule.subjectRevision} ·{" "}
                    {reviewer?.name ?? "Reviewer needed"}
                  </p>
                )}
              </li>
            );
          })}
        </ul>
      </section>
      <div className="space-y-1 border-t pt-3">
        <p>
          {impact.acceptance === "stale"
            ? "Owner must accept again before a new outcome can be measured."
            : impact.acceptance === "accepted"
              ? "Owner acceptance retained."
              : "Owner acceptance pending."}
        </p>
        {impact.missingReviewers > 0 && (
          <p>Choose an independent reviewer for each criterion to save.</p>
        )}
        {(!impact.enabled || !data.enabled) && (
          <p>Commitment writes are off for this workspace.</p>
        )}
        {(!impact.permitted || !data.canEdit) && (
          <p>Only the commitment owner or workspace owner can save.</p>
        )}
        {!impact.changed && <p>No changes to save.</p>}
      </div>
    </div>
  );
}
