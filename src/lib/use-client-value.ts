"use client";

import { useCallback, useSyncExternalStore } from "react";

const subscribeNever = () => () => {};

/**
 * A value only the browser can read (localStorage, media queries, the URL
 * hash), read without a hydration mismatch.
 *
 * The server render and hydration use `serverValue`; React then re-renders
 * with `read()`, the same two frames an effect that set state after mount
 * produced. A component mounted later on the client reads `read()` straight
 * away. Not a subscription: the value is read on each render, so `read` must
 * be cheap and return a primitive (or the same object) for an unchanged value.
 */
export function useClientValue<T>(read: () => T, serverValue: T): T {
  return useSyncExternalStore(subscribeNever, read, () => serverValue);
}

/**
 * Whether a media query matches, kept live: the reader can change it (turn
 * motion down, resize the window) while looking at the thing it governs.
 * `serverValue` is what the server render and hydration assume.
 */
export function useMediaQuery(query: string, serverValue = false): boolean {
  const subscribe = useCallback(
    (onChange: () => void) => {
      if (typeof window.matchMedia !== "function") return () => {};
      const list = window.matchMedia(query);
      list.addEventListener?.("change", onChange);
      return () => list.removeEventListener?.("change", onChange);
    },
    [query],
  );
  return useSyncExternalStore(
    subscribe,
    () =>
      typeof window.matchMedia === "function"
        ? window.matchMedia(query).matches
        : serverValue,
    () => serverValue,
  );
}

/**
 * False on the server and during hydration, true after: for portals that need
 * `document` and for values that would mismatch the server's markup.
 */
export function useIsClient(): boolean {
  return useClientValue(isClient, false);
}

function isClient(): boolean {
  return true;
}
