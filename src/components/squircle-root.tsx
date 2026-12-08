"use client";
// Mounted once in the root layout: starts the squircle engine for the whole app (@/lib/squircles).
// A ref callback with cleanup (React 19) starts and stops it. It starts once the page has loaded: streamed parts of
// the page hydrate after this span does, and corners the engine wrote onto their server HTML first read to React as
// a hydration mismatch. Until then the corners are the classes' own border-radius.
import { startSquircles } from "@/lib/squircles";

function startAfterLoad(): () => void {
  let stop: (() => void) | undefined;
  let timer: number | undefined;
  const start = () => {
    timer = window.setTimeout(() => {
      stop = startSquircles();
    }, 0);
  };
  if (document.readyState === "complete") start();
  else window.addEventListener("load", start, { once: true });
  return () => {
    window.removeEventListener("load", start);
    window.clearTimeout(timer);
    stop?.();
  };
}

export function SquircleRoot() {
  return <span hidden aria-hidden ref={() => startAfterLoad()} />;
}
