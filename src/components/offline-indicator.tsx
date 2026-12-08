"use client";

import { useSyncExternalStore } from "react";
import { WifiOff } from "@/components/jiggicons";

// Tiny offline pill. Subscribes to the browser's online/offline events
// so it auto-recovers when the connection comes back. Convex's React
// client already queues mutations while offline and replays them on
// reconnect, so the only thing the user needs to know is "your changes
// will sync".
export function OfflineIndicator() {
  const online = useSyncExternalStore(subscribeOnline, readOnline, () => true);

  if (online) return null;

  return (
    <div
      role="status"
      aria-live="polite"
      className="fixed bottom-4 left-1/2 z-50 inline-flex -translate-x-1/2 items-center gap-2 rounded-full bg-foreground px-3 py-1.5 text-xs text-background shadow-lg"
    >
      <WifiOff animate="none" className="size-3.5" aria-hidden />
      You&apos;re offline, changes will sync when you reconnect.
    </div>
  );
}

function subscribeOnline(onChange: () => void) {
  window.addEventListener("online", onChange);
  window.addEventListener("offline", onChange);
  return () => {
    window.removeEventListener("online", onChange);
    window.removeEventListener("offline", onChange);
  };
}

function readOnline(): boolean {
  return typeof navigator === "undefined" ? true : navigator.onLine;
}
