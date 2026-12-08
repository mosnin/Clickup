"use client";
// Mounted once in the root layout: starts the squircle engine for the whole app (@/lib/squircles).
// A ref callback with cleanup (React 19) starts and stops it. It starts once hydration is over: React hydrates
// streamed parts of the page in later tasks, even after the load event, and corners the engine wrote onto their
// server HTML first read to React as a hydration mismatch. So it waits for the load event and then for the main
// thread to go quiet (two full idle periods in a row), at most five seconds. Until then corners are the classes' own.
import { startSquircles } from "@/lib/squircles";

const QUIET_MS = 40;
const MAX_WAIT_MS = 5000;

function startAfterHydration(): () => void {
  let stop: (() => void) | undefined;
  let cancel: (() => void) | undefined;
  let cancelled = false;
  // Safari has no requestIdleCallback; there a short timeout stands in for an idle period.
  const idle = (fn: (quiet: boolean) => void) => {
    if (typeof window.requestIdleCallback === "function") {
      const id = window.requestIdleCallback((d) => fn(d.timeRemaining() >= QUIET_MS));
      cancel = () => window.cancelIdleCallback(id);
    } else {
      const id = setTimeout(() => fn(true), 200);
      cancel = () => clearTimeout(id);
    }
  };
  const begin = () => {
    const until = performance.now() + MAX_WAIT_MS;
    let quiet = 0;
    const tick = (wasQuiet: boolean) => {
      if (cancelled) return;
      quiet = wasQuiet ? quiet + 1 : 0;
      if (quiet >= 2 || performance.now() > until) stop = startSquircles();
      else idle(tick);
    };
    idle(tick);
  };
  if (document.readyState === "complete") begin();
  else window.addEventListener("load", begin, { once: true });
  return () => {
    cancelled = true;
    window.removeEventListener("load", begin);
    cancel?.();
    stop?.();
  };
}

export function SquircleRoot() {
  return <span hidden aria-hidden ref={() => startAfterHydration()} />;
}
