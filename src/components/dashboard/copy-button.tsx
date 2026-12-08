"use client";

import { useEffect, useRef, useState } from "react";
import type { JiggiconHandle } from "jiggicons-react";
import { Checkmark, Copy } from "@/components/jiggicons";
import { playIcon } from "@/lib/icon-play";
import { cn } from "@/lib/utils";

// The copy moment: pressing Copy swaps the glyph to a check inside a fixed
// box (Transitions.dev icon swap, `.t-icon-swap` in styles/transitions.css,
// timed by the kit tokens so the motion setting reaches it), the check plays
// once with its sound as it lands, and it reverts on its own, silently: the
// "did that work?" moment every copy button otherwise leaves hanging. One
// component so agent keys, connect snippets and anything else copied all
// confirm identically.

export function CopyButton({
  value,
  label,
  name,
  className,
  iconClassName = "h-3.5 w-3.5",
}: {
  value: string;
  /** Visible label; omit for an icon-only button (aria-label still set). */
  label?: string;
  /** Accessible name for an icon-only button, when "Copy" is not enough. */
  name?: string;
  className?: string;
  iconClassName?: string;
}) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const check = useRef<JiggiconHandle | null>(null);

  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );

  return (
    <button
      type="button"
      aria-label={label ?? name ?? "Copy"}
      title={label ?? name ?? "Copy"}
      onClick={() => {
        void navigator.clipboard.writeText(value);
        // Only a copy the person made plays the check (and its sound).
        if (!copied) playIcon(check.current);
        setCopied(true);
        if (timer.current) clearTimeout(timer.current);
        timer.current = setTimeout(() => setCopied(false), 1600);
      }}
      className={className}
    >
      <span
        className="t-icon-swap"
        data-state={copied ? "b" : "a"}
        style={{ width: "1em", height: "1em" }}
      >
        <span className="t-icon" data-icon="a" aria-hidden>
          <Copy className={iconClassName} />
        </span>
        <span className="t-icon" data-icon="b" aria-hidden>
          <Checkmark
            ref={check}
            animate="none"
            sound
            className={cn(iconClassName, "text-positive")}
          />
        </span>
      </span>
      {label ? <span>{copied ? "Copied" : label}</span> : null}
    </button>
  );
}
