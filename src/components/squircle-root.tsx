"use client";
// Mounted once in the root layout: starts the squircle engine for the whole app (@/lib/squircles).
// A ref callback with cleanup (React 19) starts and stops it.
import { startSquircles } from "@/lib/squircles";

export function SquircleRoot() {
  return <span hidden aria-hidden ref={() => startSquircles()} />;
}
