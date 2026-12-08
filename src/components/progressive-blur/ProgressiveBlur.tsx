/**
 * <ProgressiveBlur>: the spec's fixed edge blur (specs/progressive-blur.md) as
 * a React component. The markup is the spec's, unchanged: one container per
 * edge, eight ordered `.layer` children. Styles live in progressive-blur.css
 * (load it globally). No JavaScript runs; there are no listeners, observers
 * or state, so it is a server component (no "use client").
 *
 *   <ProgressiveBlur />                 both edges (the spec's default)
 *   <ProgressiveBlur edges="bottom" />  one edge
 *
 * Render it ONCE, in the page shell, never per section, and never inside a
 * transformed ancestor (a transform changes what `position: fixed` is fixed
 * to). It is decorative: aria-hidden, pointer-events none.
 *
 * Stacking: above page content, below floating nav and controls. Set
 * `--progressive-blur-z` (or pass `zIndex`) between the two in the product's
 * scale; floating UI that must stay sharp and clickable needs a higher z-index.
 */

import type { CSSProperties } from "react";
import { cn } from "@/lib/utils";

export type ProgressiveBlurEdges = "both" | "top" | "bottom";

export type ProgressiveBlurProps = {
  edges?: ProgressiveBlurEdges;
  /** Overrides --progressive-blur-z for this instance. */
  zIndex?: number;
};

const LAYERS = [1, 2, 3, 4, 5, 6, 7, 8] as const;
// Operate: the design lint wants classes composed with cn(), so the eight
// layer names are spelled out rather than built from a template.
const BLUR_CLASS = [
  "blur-1",
  "blur-2",
  "blur-3",
  "blur-4",
  "blur-5",
  "blur-6",
  "blur-7",
  "blur-8",
] as const;

function Edge({ side, style }: { side: "top" | "bottom"; style?: CSSProperties }) {
  return (
    <div className={cn("progressive-blur", side === "top" ? "top-blur" : "bottom-blur")} aria-hidden="true" style={style}>
      {LAYERS.map((n) => (
        <div key={n} className={cn("layer", BLUR_CLASS[n - 1])} />
      ))}
    </div>
  );
}

export function ProgressiveBlur({ edges = "both", zIndex }: ProgressiveBlurProps) {
  const style = zIndex === undefined ? undefined : ({ zIndex } as CSSProperties);
  return (
    <>
      {edges !== "bottom" && <Edge side="top" style={style} />}
      {edges !== "top" && <Edge side="bottom" style={style} />}
    </>
  );
}
