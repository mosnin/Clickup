"use client";
// Mounted once in the root layout: starts the squircle engine for the whole app (@/lib/squircles).
// A ref callback with cleanup (React 19) starts and stops it. The engine only draws on elements React has hydrated:
// streamed parts of the page arrive and hydrate after this span does, and corners written onto their server HTML
// first read to React as a hydration mismatch. Until an element hydrates its corners are its classes' own radius.
import { startSquircles } from "@/lib/squircles";

// React marks every node it owns with a "__reactFiber$<id>" property as it creates or hydrates it. It is not a
// public API, so the engine draws on an element anyway if the mark never comes (see SquircleOptions.ready).
const hydrated = (el: HTMLElement) => Object.keys(el).some((key) => key.startsWith("__reactFiber$"));

export function SquircleRoot() {
  return <span hidden aria-hidden ref={() => startSquircles(document, { ready: hydrated })} />;
}
