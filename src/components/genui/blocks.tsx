"use client";

/**
 * The React side of the generative UI vocabulary (src/lib/genui/vocabulary.ts), drawn with Operate's own
 * surfaces and tokens in both themes: the card is one `.bento`, wells inside it are `.bento-tile`, states
 * are outlined `.ui-chip`s, charts are the panel renderer's `SvgChart`. No icons: a word says it.
 *
 * Everything here builds React nodes from props: no HTML strings, no styles from the program, no URL fetched.
 * Buttons and forms never act on their own: they post a message as the person who pressed them, through the
 * host (`useGenuiHost`), which is the composer's own write path.
 */
import { type ReactNode, useState } from "react";
import { useGenuiHost } from "./host";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { SvgChart } from "@/components/charts/operate/svg-charts";
import { useToast } from "@/components/toast";
import { DEFAULT_STYLE, seriesColor } from "@/lib/component-style";
import { LIMITS, safeHref } from "@/lib/genui/client";
import { cn } from "@/lib/utils";

type Node = ReactNode;
const str = (v: unknown) => (typeof v === "string" ? v : typeof v === "number" ? String(v) : "");
const clip = (v: unknown, n: number = LIMITS.text) => {
  const s = str(v);
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
};
const list = <T,>(v: unknown): T[] => (Array.isArray(v) ? (v as T[]) : []);

/** The one surface. Blocks inside separate by spacing and wells, never by another frame. */
export function CardBlock({ title, children }: { title?: string; children: Node }) {
  return (
    <div className="bento mt-2 flex max-w-xl flex-col gap-3.5 px-4 py-3.5" data-genui="card">
      {title && <h3 className="min-w-0 truncate text-sm font-medium">{clip(title, 120)}</h3>}
      {children}
    </div>
  );
}

export function TextBlock({ text, tone }: { text: string; tone?: string }) {
  return <p className={cn("whitespace-pre-wrap break-words text-sm leading-relaxed", tone === "muted" && "text-muted-foreground")}>{clip(text)}</p>;
}

// Signal colours are identity, not status: alarm is text-danger and everything else is neutral.
export function CalloutBlock({ text, tone, title }: { text: string; tone?: string; title?: string }) {
  const alarm = tone === "danger" || tone === "warning";
  return (
    <div className="bento-tile px-3 py-2.5 text-sm leading-relaxed" role="note">
      {title && <div className={cn("break-words font-medium", alarm && "text-danger")}>{clip(title, 120)}</div>}
      <div className={cn("whitespace-pre-wrap break-words", alarm && !title && "text-danger")}>{clip(text)}</div>
    </div>
  );
}

const STATE: Record<string, string> = { done: "Done", working: "Working", waiting: "Waiting", blocked: "Blocked", failed: "Failed" };

export function StatusBlock({ title, state, detail }: { title: string; state: string; detail?: string }) {
  const alarm = state === "failed" || state === "blocked";
  return (
    <div className="flex items-start justify-between gap-3">
      <div className="min-w-0">
        <div className="break-words text-sm font-medium">{clip(title, 160)}</div>
        {detail && <div className="mt-0.5 break-words text-xs text-muted-foreground">{clip(detail, 300)}</div>}
      </div>
      <span className={cn("ui-chip shrink-0 px-2 py-0.5 text-xs", alarm ? "text-danger" : "text-muted-foreground")}>{STATE[state] ?? "Working"}</span>
    </div>
  );
}

export function MetricsBlock({ items, renderNode }: { items: unknown; renderNode: (v: unknown) => Node }) {
  const n = Math.min(list(items).length, 4);
  return <div className={cn("grid grid-cols-2 gap-2", n >= 3 && "sm:grid-cols-3", n >= 4 && "sm:grid-cols-4")}>{renderNode(list(items).slice(0, 8))}</div>;
}

const TREND: Record<string, string> = { up: "↑", down: "↓" };

export function MetricBlock({ label, value, change, trend }: { label: string; value: string; change?: string; trend?: string }) {
  if (!str(label).trim() && !str(value).trim()) return null;
  return (
    <div className="bento-tile min-w-0 px-3 py-2.5">
      <div className="truncate text-xs text-muted-foreground">{clip(label, 60)}</div>
      <div className="font-title mt-0.5 truncate text-xl font-medium tabular-nums">{clip(value, 24)}</div>
      {change && (
        <div className="mt-0.5 truncate text-xs tabular-nums text-muted-foreground">
          {TREND[str(trend)] && <span aria-label={trend === "up" ? "Up" : "Down"}>{TREND[str(trend)]} </span>}
          {clip(change, 40)}
        </div>
      )}
    </div>
  );
}

export function FieldsBlock({ items, renderNode }: { items: unknown; renderNode: (v: unknown) => Node }) {
  return <dl className="grid grid-cols-[minmax(0,auto)_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-sm">{renderNode(list(items).slice(0, 24))}</dl>;
}

export function FieldBlock({ label, value }: { label: string; value: string }) {
  return (
    <div className="contents">
      <dt className="max-w-[14ch] truncate text-muted-foreground">{clip(label, 60)}</dt>
      <dd className="min-w-0 whitespace-pre-wrap break-words">{clip(value, 600)}</dd>
    </div>
  );
}

const isNum = (v: unknown) => typeof v === "number" || (typeof v === "string" && /^[-+]?[$€£]?\d[\d,.]*\s?[%kKmMbB]?$/.test(v.trim()));

export function TableBlock({ columns, rows, caption }: { columns: unknown; rows: unknown; caption?: string }) {
  const cols = list<unknown>(columns).slice(0, LIMITS.tableColumns).map((c) => clip(c, 40));
  const all = list<unknown[]>(rows).filter(Array.isArray);
  const shown = all.slice(0, LIMITS.tableRows);
  const numeric = cols.map((_, ci) => shown.length > 0 && shown.every((r) => r[ci] == null || r[ci] === "" || isNum(r[ci])));
  const cell = (v: unknown) => (v == null || v === "" ? <span className="text-muted-foreground">–</span> : clip(v, 200));
  const label = caption ? clip(caption, 80) : "Table";
  // A narrow card never hides a column: below the card's own width for a table, each row becomes a record
  // (the first field as its title, the rest as label and value pairs). A container query, so the answer is
  // about the card, never the viewport.
  return (
    <figure className="@container min-w-0">
      <ul className="divide-y divide-border @lg:hidden" aria-label={label}>
        {shown.map((r, ri) => (
          <li key={ri} className="py-2.5 first:pt-0 last:pb-0">
            <div className="break-words text-sm font-medium">{cell(r[0])}</div>
            {cols.length > 1 && (
              <dl className="mt-1 grid grid-cols-[minmax(0,auto)_minmax(0,1fr)] gap-x-4 gap-y-0.5 text-sm">
                {cols.slice(1).map((c, i) => (
                  <div key={i} className="contents">
                    <dt className="max-w-[14ch] truncate text-muted-foreground">{c}</dt>
                    <dd className={cn("min-w-0 break-words", numeric[i + 1] && "tabular-nums")}>{cell(r[i + 1])}</dd>
                  </div>
                ))}
              </dl>
            )}
          </li>
        ))}
      </ul>
      <div className="hidden overflow-x-auto @lg:block" tabIndex={0} role="region" aria-label={label}>
        <table className="w-full border-collapse text-sm">
          <thead>
            <tr className="border-b border-border">
              {cols.map((c, i) => (
                <th key={i} scope="col" className={cn("whitespace-nowrap px-3 py-2 font-normal text-muted-foreground first:pl-0 last:pr-0", numeric[i] ? "text-right" : "text-left")}>
                  {c}
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {shown.map((r, ri) => (
              <tr key={ri}>
                {cols.map((_, ci) => (
                  <td key={ci} className={cn("max-w-[28ch] px-3 py-2 align-top first:pl-0 last:pr-0", numeric[ci] ? "whitespace-nowrap text-right tabular-nums" : "min-w-24 break-words")}>
                    {cell(r[ci])}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {(caption || all.length > shown.length) && (
        <figcaption className="mt-1.5 text-xs text-muted-foreground">
          {caption && <span className="block">{clip(caption, 200)}</span>}
          {all.length > shown.length && <span className="block">{`First ${shown.length} of ${all.length} rows`}</span>}
        </figcaption>
      )}
    </figure>
  );
}

// Past a million, compact ("1.2B"), so a figure never pushes its bar off a phone.
const fmt = (n: number, unit?: string) =>
  `${Math.abs(n) >= 1e6 ? n.toLocaleString(undefined, { notation: "compact", maximumFractionDigits: 1 }) : n.toLocaleString(undefined, { maximumFractionDigits: 2 })}${unit ? (unit.length > 2 ? ` ${unit}` : unit) : ""}`;

/** The panel renderer's own charts, with its default look: a generated chart is drawn like any panel's. */
export function ChartBlock({ kind, labels, values, unit }: { kind: string; labels: unknown; values: unknown; unit?: string }) {
  const ls = list<unknown>(labels).map((l) => clip(l, 40));
  const vs = list<unknown>(values).map(Number);
  const points = ls.slice(0, LIMITS.chartPoints).map((label, i) => ({ key: `${i}`, label, value: Number.isFinite(vs[i]) ? vs[i]! : 0 }));
  const u = unit ? clip(unit, 8) : "";
  if (!points.length) return null;
  const shape = kind === "line" ? "line" : kind === "donut" ? "donut" : "column";
  const label = points.map((p) => `${p.label} ${fmt(p.value, u)}`).join(", ");
  return (
    <figure className="min-w-0">
      <SvgChart kind={shape} series={[{ key: "s", label: "", points }]} style={{ ...DEFAULT_STYLE, axes: shape === "donut" ? "none" : "x" }} unit={u} height={shape === "donut" ? 140 : 120} label={label} />
      {/* The numbers as text beside the drawing: the chart is for the eye, the list is the data. */}
      {shape === "donut" && (
        <ul className="mt-2 grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-2 gap-y-1 text-sm">
          {points.map((p, i) => (
            <li key={p.key} className="contents">
              {/* Legend swatches are squares. */}
              <span aria-hidden className="size-2.5" style={{ background: seriesColor(DEFAULT_STYLE.palette, i) }} />
              <span className="truncate">{p.label}</span>
              <span className="text-right tabular-nums text-muted-foreground">{fmt(p.value, u)}</span>
            </li>
          ))}
        </ul>
      )}
    </figure>
  );
}

export function ChecklistBlock({ items, renderNode }: { items: unknown; renderNode: (v: unknown) => Node }) {
  return <ul className="space-y-1.5">{renderNode(list(items).slice(0, 30))}</ul>;
}

export function CheckBlock({ text, done, owner }: { text: string; done: boolean; owner?: string }) {
  return (
    <li className="flex gap-2.5 text-sm">
      <span aria-hidden className={cn("mt-0.5 grid size-4 shrink-0 place-items-center rounded-sm border text-tiny leading-none", done ? "border-foreground bg-foreground text-background" : "border-border")}>
        {done ? "✓" : ""}
      </span>
      <span className="sr-only">{done ? "Done:" : "To do:"}</span>
      <span className="min-w-0 break-words">
        <span className={cn(done && "text-muted-foreground line-through")}>{clip(text, 300)}</span>
        {owner && <span className="block text-xs text-muted-foreground">{clip(owner, 40)}</span>}
      </span>
    </li>
  );
}

export function TimelineBlock({ items, renderNode }: { items: unknown; renderNode: (v: unknown) => Node }) {
  return <ol className="relative space-y-3 border-l border-border">{renderNode(list(items).slice(0, 20))}</ol>;
}

export function EventBlock({ title, at, detail, state }: { title: string; at?: string; detail?: string; state?: string }) {
  return (
    <li className="pl-4">
      <div className="flex flex-wrap items-baseline gap-x-2">
        <span className={cn("break-words text-sm", state === "current" && "font-medium", state === "upcoming" && "text-muted-foreground")}>{clip(title, 160)}</span>
        {at && <span className="text-xs tabular-nums text-muted-foreground">{clip(at, 40)}</span>}
        {state === "current" && <span className="ui-chip px-2 text-xs">Now</span>}
      </div>
      {detail && <div className="mt-0.5 break-words text-xs text-muted-foreground">{clip(detail, 300)}</div>}
    </li>
  );
}

/** Line diff by longest common subsequence; small inputs only (the program is capped). */
export function diffLines(a: string[], b: string[]): { kind: " " | "-" | "+"; text: string }[] {
  const n = Math.min(a.length, 200);
  const m = Math.min(b.length, 200);
  const dp = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i]![j] = a[i] === b[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
  const out: { kind: " " | "-" | "+"; text: string }[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push({ kind: " ", text: a[i]! });
      i++;
      j++;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) out.push({ kind: "-", text: a[i++]! });
    else out.push({ kind: "+", text: b[j++]! });
  }
  while (i < n) out.push({ kind: "-", text: a[i++]! });
  while (j < m) out.push({ kind: "+", text: b[j++]! });
  return out;
}

export function DiffBlock({ before, after, label }: { before: string; after: string; label?: string }) {
  const rows = diffLines(str(before).split("\n"), str(after).split("\n"));
  return (
    <figure className="min-w-0">
      {label && <figcaption className="mb-1.5 text-xs text-muted-foreground">{clip(label, 120)}</figcaption>}
      <div className="bento-tile overflow-x-auto py-1.5 font-mono text-xs leading-relaxed" tabIndex={0} role="region" aria-label={label ? clip(label, 80) : "Changes"}>
        {rows.map((r, i) => (
          <div key={i} className={cn("flex whitespace-pre px-3", r.kind === "-" && "bg-destructive/10", r.kind === "+" && "bg-positive/10")}>
            <span aria-hidden className="w-4 shrink-0 select-none text-muted-foreground">
              {r.kind === " " ? "" : r.kind === "-" ? "−" : "+"}
            </span>
            <span className="sr-only">{r.kind === "-" ? "Removed: " : r.kind === "+" ? "Added: " : ""}</span>
            <span>{r.text || " "}</span>
          </div>
        ))}
      </div>
    </figure>
  );
}

export function CodeBlock({ code, language }: { code: string; language?: string }) {
  const { toast } = useToast();
  const text = clip(code, 6_000);
  const copy = () =>
    void navigator.clipboard.writeText(text).then(
      () => toast("Copied"),
      () => toast("Couldn't copy. Select it and copy instead", { kind: "error" }),
    );
  return (
    <div className="min-w-0">
      <pre className="bento-tile max-h-80 overflow-auto px-3 py-2.5 font-mono text-xs leading-relaxed" tabIndex={0} aria-label={language ? `${clip(language, 20)} code` : "Code"}>
        <code>{text}</code>
      </pre>
      <Button variant="ghost" size="xs" onClick={copy} className="mt-1">
        Copy
      </Button>
    </div>
  );
}

export function LinkBlock({ title, url, description }: { title: string; url: string; description?: string }) {
  const href = safeHref(str(url));
  if (!href) return <TextBlock text={`${str(title)} (${str(url)})`} />;
  const host = new URL(href).host.replace(/^www\./, "");
  return (
    <a href={href} target="_blank" rel="noopener noreferrer nofollow" referrerPolicy="no-referrer" className="-mx-2 block rounded-lg px-2 py-2 transition-colors hover:bg-muted">
      <div className="truncate text-sm font-medium underline decoration-muted-foreground underline-offset-2">{clip(title, 120)}</div>
      {description && <div className="truncate text-xs text-muted-foreground">{clip(description, 160)}</div>}
      <div className="truncate text-xs text-muted-foreground">{host}</div>
    </a>
  );
}

type InputProps = { name: string; label: string; kind?: string; options?: string[]; required?: boolean };
const inputOf = (v: unknown): InputProps | null => {
  const node = v as { type?: string; typeName?: string; props?: InputProps } | null;
  return node && node.type === "element" && node.typeName === "Input" && node.props ? node.props : null;
};

export function FormBlock({ fields, submit }: { fields: unknown; submit: string }) {
  const host = useGenuiHost();
  const { toast } = useToast();
  const inputs = list<unknown>(fields).map(inputOf).filter((f): f is InputProps => !!f && !!f.name).slice(0, LIMITS.formFields);
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  if (!inputs.length) return null;
  const off = sent || busy || host.streaming;
  return (
    <form
      className="space-y-3"
      onSubmit={async (e) => {
        e.preventDefault();
        const data = new FormData(e.currentTarget);
        const lines = inputs.map((f) => `${clip(f.label, 60)}: ${String(data.get(f.name) ?? "").trim() || "–"}`);
        setBusy(true);
        try {
          await host.send(lines.join("\n"));
          setSent(true);
        } catch {
          toast("Couldn't send your answers. Try again", { kind: "error" });
        } finally {
          setBusy(false);
        }
      }}
    >
      <fieldset disabled={off} className="space-y-3">
        {inputs.map((f, i) => {
          const id = `genui-${f.name}-${i}`;
          const opts = list<unknown>(f.options).map((o) => clip(o, 80)).filter(Boolean).slice(0, 20);
          return (
            <div key={id}>
              <label htmlFor={id} className="mb-1 block text-sm text-muted-foreground">
                {clip(f.label, 80)}
                {f.required && <span aria-hidden> *</span>}
              </label>
              {f.kind === "longtext" ? (
                <textarea
                  id={id}
                  name={f.name}
                  required={!!f.required}
                  rows={3}
                  maxLength={2_000}
                  className="border-input w-full min-w-0 rounded-md border bg-transparent px-3 py-2 text-base outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:opacity-50 md:text-sm dark:bg-input/30"
                />
              ) : f.kind === "choice" && opts.length ? (
                <Select name={f.name} required={!!f.required} disabled={off}>
                  <SelectTrigger id={id} className="w-full">
                    <SelectValue placeholder="Choose" />
                  </SelectTrigger>
                  <SelectContent>
                    {[...new Set(opts)].map((o) => (
                      <SelectItem key={o} value={o}>
                        {o}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              ) : (
                <Input id={id} name={f.name} required={!!f.required} type={f.kind === "number" ? "number" : f.kind === "email" ? "email" : f.kind === "date" ? "date" : "text"} maxLength={500} />
              )}
            </div>
          );
        })}
      </fieldset>
      <Button type="submit" size="sm" disabled={off}>
        {sent ? "Sent" : clip(submit, 40) || "Send"}
      </Button>
    </form>
  );
}

type ReplyProps = { label: string; message?: string };
export function RepliesBlock({ items }: { items: unknown }) {
  const host = useGenuiHost();
  const { toast } = useToast();
  const replies = list<unknown>(items)
    .map((v) => {
      const n = v as { type?: string; typeName?: string; props?: ReplyProps } | null;
      return n?.type === "element" && n.typeName === "Reply" && n.props?.label ? n.props : null;
    })
    .filter((r): r is ReplyProps => !!r)
    .slice(0, LIMITS.replies);
  const [chosen, setChosen] = useState<number | null>(null);
  if (!replies.length) return null;
  return (
    <div className="flex flex-wrap gap-2" role="group" aria-label="Suggested replies">
      {replies.map((r, i) => (
        <Button
          key={i}
          type="button"
          size="sm"
          variant="outline"
          aria-pressed={chosen === i}
          disabled={chosen !== null || host.streaming}
          onClick={async () => {
            setChosen(i);
            try {
              await host.send(clip(r.message || r.label, 500));
            } catch {
              setChosen(null);
              toast("Couldn't send that. Try again", { kind: "error" });
            }
          }}
        >
          {clip(r.label, 40)}
        </Button>
      ))}
    </div>
  );
}
