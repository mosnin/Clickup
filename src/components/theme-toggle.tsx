"use client";

import { useEffect, useState } from "react";
import { Desktop, WeatherMoon, WeatherSunny } from "@/components/jiggicons";
import { cn } from "@/lib/utils";
import { useClientValue, useIsClient } from "@/lib/use-client-value";

// Light / Dark / System theme switch. The actual `data-theme` attribute is
// stamped by the inline script in the root layout before paint; this control
// just persists the choice and re-resolves it live. "system" clears the
// stored preference and follows the OS (kept in sync via a media listener).

type Choice = "light" | "dark" | "system";

function resolve(choice: Choice): "light" | "dark" {
  if (choice === "system") {
    return window.matchMedia("(prefers-color-scheme: dark)").matches
      ? "dark"
      : "light";
  }
  return choice;
}

function apply(choice: Choice) {
  document.documentElement.dataset.theme = resolve(choice);
}

/** Persist + apply a theme choice from anywhere (e.g. the command palette). */
export function setTheme(choice: Choice) {
  try {
    if (choice === "system") localStorage.removeItem("theme");
    else localStorage.setItem("theme", choice);
  } catch {
    /* ignore */
  }
  apply(choice);
}
export type ThemeChoice = Choice;

function readStoredChoice(): Choice {
  try {
    const stored = localStorage.getItem("theme");
    return stored === "dark" || stored === "light" ? stored : "system";
  } catch {
    /* private mode */
    return "system";
  }
}

export function ThemeToggle({ collapsed }: { collapsed?: boolean }) {
  // The stored choice is read on the client only; one picked here since wins.
  const mounted = useIsClient();
  const stored = useClientValue(readStoredChoice, "system");
  const [picked, setChoice] = useState<Choice | null>(null);
  const choice = picked ?? stored;

  // When following the OS, react to OS changes live.
  useEffect(() => {
    if (choice !== "system") return;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = () => apply("system");
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, [choice]);

  function pick(next: Choice) {
    setChoice(next);
    try {
      if (next === "system") localStorage.removeItem("theme");
      else localStorage.setItem("theme", next);
    } catch {
      /* ignore */
    }
    apply(next);
  }

  const OPTIONS: { key: Choice; label: string; Icon: typeof WeatherSunny }[] = [
    { key: "light", label: "Light", Icon: WeatherSunny },
    { key: "dark", label: "Dark", Icon: WeatherMoon },
    { key: "system", label: "System", Icon: Desktop },
  ];

  // Collapsed rail: one button that cycles light → dark → system.
  if (collapsed) {
    const order: Choice[] = ["light", "dark", "system"];
    const Active = OPTIONS.find((o) => o.key === choice)!.Icon;
    return (
      <button
        type="button"
        aria-label={`Theme: ${choice}. Click to change.`}
        onClick={() => pick(order[(order.indexOf(choice) + 1) % order.length])}
        className="group relative inline-flex size-8 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
      >
        {/* suppressHydrationWarning: pre-mount the icon is a guess; the stored
            choice resolves on mount. */}
        <span suppressHydrationWarning>
          {mounted ? <Active className="size-4" /> : <Desktop className="size-4" />}
        </span>
      </button>
    );
  }

  return (
    <div className="flex w-full items-center justify-between gap-0.5" role="group" aria-label="Theme">
      {OPTIONS.map(({ key, label, Icon }) => (
        <button
          key={key}
          type="button"
          aria-label={label}
          aria-pressed={mounted && choice === key}
          title={label}
          onClick={() => pick(key)}
          className={cn(
            "inline-flex h-6 flex-1 items-center justify-center rounded-full transition-colors",
            mounted && choice === key
              ? "bg-accent font-medium text-foreground"
              : "text-muted-foreground hover:bg-accent hover:text-accent-foreground",
          )}
        >
          <Icon className="size-3.5" />
        </button>
      ))}
    </div>
  );
}
