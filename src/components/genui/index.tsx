"use client";

/**
 * Generative UI in a message: an agent's message can carry a small interactive card (a status, figures, a
 * table, a form, a task) under its words. See Podium's docs/GENUI.md and src/lib/genui.
 *
 * This file is the eager part and stays tiny. The renderer (OpenUI plus the blocks) loads on demand; until
 * it has, a skeleton holds the card's likely height, so nothing below moves when it lands. The words are
 * always above it, so a card that can't be drawn simply isn't.
 */
import { lazy, Suspense, useMemo } from "react";
import { GenuiHostContext, type GenuiHost } from "./host";
import type { GenuiCard } from "@/lib/genui/client";

// OpenUI mounts its developer widget in dev builds, loaded from a CDN. Operate wants neither.
(globalThis as Record<symbol, unknown>)[Symbol.for("openui.devtools.autoMount")] = true;

const load = () => import("./render");
const Render = lazy(load);

/** Warm the renderer before the first card scrolls into view. Safe to call often. */
export function preloadGenui() {
  void load().catch(() => {});
}

/** A rough height for the skeleton, from what the program asks for, so the card lands where it was held. */
export function estimateHeight(program: string): number {
  const count = (re: RegExp) => (program.match(re) ?? []).length;
  const rows = count(/^\s*\[|\],\s*\[/gm) + count(/\bCheck\(|\bEvent\(|\bField\(|\bInput\(/g) * 1.2;
  const blocks = count(/\b(Text|Callout|Status|Metrics|Table|Chart|Diff|Code|Link|Replies|Task)\(/g);
  const est = 40 + blocks * 52 + rows * 30 + count(/\bChart\(/g) * 80 + count(/\bForm\(/g) * 60;
  return Math.round(Math.min(420, Math.max(96, est)));
}

function Skeleton({ height }: { height: number }) {
  return (
    <div aria-hidden className="bento mt-2 max-w-xl px-4 py-3.5" style={{ height }}>
      <div className="h-3 w-2/5 animate-pulse rounded-md bg-muted motion-reduce:animate-none" />
      <div className="mt-3 h-3 w-4/5 animate-pulse rounded-md bg-muted motion-reduce:animate-none" />
      <div className="mt-3 h-3 w-3/5 animate-pulse rounded-md bg-muted motion-reduce:animate-none" />
    </div>
  );
}

export function GenuiMessage({ card, send, streaming = false }: { card: GenuiCard; send: (text: string) => Promise<void>; streaming?: boolean }) {
  const host = useMemo<GenuiHost>(() => ({ send, streaming }), [send, streaming]);
  const height = useMemo(() => estimateHeight(card.program), [card.program]);
  return (
    <GenuiHostContext.Provider value={host}>
      <Suspense fallback={<Skeleton height={height} />}>
        <Render program={card.program} streaming={streaming} />
      </Suspense>
    </GenuiHostContext.Provider>
  );
}
