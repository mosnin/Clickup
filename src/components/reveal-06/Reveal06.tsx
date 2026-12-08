"use client";

/**
 * React bindings for the reveal-06 gradient sweep. Requires reveal-06.css
 * (globally, so the hidden state is in place before first paint) and the
 * product's token mapping for --reveal-resting-color and --reveal-color-1..5.
 *
 *   <h1>Your agents, <Reveal06>finally on one page.</Reveal06></h1>
 *
 *   // or, for markup you already have:
 *   const ref = useRef<HTMLDivElement>(null);
 *   useTextReveal06(ref);   // runs textReveal06(ref.current), cleans up on unmount
 *
 * One sweep per page. Marketing: the hero's key phrase or one closing line.
 * Apps: only a milestone headline (onboarding finished, first run).
 * Never dashboards, lists, body copy or repeated UI.
 */

import { useEffect, useRef, type ReactNode, type RefObject } from "react";
import { textReveal06 } from "./textReveal06";

/** Initialise every [data-reveal-06] inside `ref.current` on mount; disconnect on unmount. */
export function useTextReveal06(ref: RefObject<Element | null>): void {
  useEffect(() => {
    const scope = ref.current;
    if (!scope) return;
    return textReveal06(scope);
  }, [ref]);
}

export type Reveal06Props = {
  children: ReactNode;
  /** Visible ratio that triggers it, 0..1. Default 0.5. */
  threshold?: number;
  /** Seconds. Default 1.2. */
  duration?: number;
  /** Seconds. Default 0.1. */
  delay?: number;
  /** Final text colour, if not the mapped --reveal-resting-color (e.g. "var(--foreground)"). */
  restingColor?: string;
  className?: string;
};

/**
 * The words that sweep, as an inline span. The display:contents wrapper is
 * the scope textReveal06 searches (it looks at descendants, not the node
 * itself) and owns this instance's cleanup.
 */
export function Reveal06({ children, threshold, duration, delay, restingColor, className }: Reveal06Props) {
  const scope = useRef<HTMLSpanElement>(null);
  useTextReveal06(scope);
  return (
    <span ref={scope} style={{ display: "contents" }}>
      <span
        data-reveal-06=""
        data-threshold={threshold}
        data-duration={duration}
        data-delay={delay}
        data-resting-color={restingColor}
        className={className}
      >
        {children}
      </span>
    </span>
  );
}
