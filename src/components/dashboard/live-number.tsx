"use client";

import { useSyncExternalStore } from "react";
import { LiveNumber as Flow } from "@/components/number-flow/LiveNumber";
import { motionScale } from "@/lib/anime";

// A number that visibly *becomes* its new value.
//
// For values that change because something happened: an agent completed a
// task, a rollup moved under you. A number that silently swaps is a number
// nobody notices changed, so the digits roll to the new value (NumberFlow,
// through the kit's one number primitive).
//
// First render writes the value directly: a page should not perform its own
// arrival, only its changes. NumberFlow already behaves that way.
//
// Only a plain number rolls. A value that arrives as a string ("3/5", "n/a")
// is shown as it is: pre-formatted text cannot roll, only swap.
//
// The person's motion setting reaches it too: at 0 the value changes without
// the roll, as it does under the OS reduced-motion preference (which
// NumberFlow honours on its own).

function asNumber(value: string | number): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  const trimmed = value.trim();
  if (!/^-?\d+(\.\d+)?$/.test(trimmed)) return null;
  return Number(trimmed);
}

const noSubscribe = () => () => {};

/**
 * False when the person turned motion off. The server snapshot is true, so
 * hydration matches; the client read replaces it without an effect.
 */
export function useNumberMotion(): boolean {
  return useSyncExternalStore(
    noSubscribe,
    () => motionScale() > 0,
    () => true,
  );
}

export function LiveNumber({
  value,
  className,
}: {
  value: string | number;
  className?: string;
}) {
  const animated = useNumberMotion();
  const numeric = asNumber(value);
  if (numeric === null) return <span className={className}>{String(value)}</span>;
  return <Flow value={numeric} animated={animated} className={className} />;
}
