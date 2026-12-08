"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { JiggiconHandle } from "jiggicons-react";
import { playIcon } from "@/lib/icon-play";
import { CheckmarkCircle, Delete, Dismiss, DismissCircle, Info } from "@/components/jiggicons";
import { AnimatePresence, EASE, motion } from "@/components/motion";
import { scaled } from "@/lib/anime";
import { iconSound } from "@/lib/sound";

// App-wide toast system. One stack, bottom-center, popover-surface pills —
// the same voice everywhere. Two jobs:
//
//   1. Feedback: toast("Saved") / toast("Couldn't move task", { kind: "error" })
//   2. Undo-able deletes: instead of window.confirm, hide the row locally,
//      then toast("Agent deleted", { action: {...Undo}, onExpire: commit }).
//      onExpire runs when the toast times out or is dismissed — the
//      destructive mutation only happens after the undo window closes.
//
// Mounted once in the dashboard layout via <ToastProvider>.

export type ToastKind = "success" | "error" | "info";

type ToastOptions = {
  kind?: ToastKind;
  /** ms before auto-dismiss. Defaults to 4000 (6000 when there's an action). */
  duration?: number;
  /** Renders a bold action button (e.g. Undo). Clicking it skips onExpire. */
  action?: { label: string; onClick: () => void };
  /** Runs when the toast times out or is dismissed — NOT when the action is
   * clicked. Use for deferred destructive commits. */
  onExpire?: () => void;
};

type ToastItem = {
  id: number;
  message: string;
  kind: ToastKind;
  action?: { label: string; onClick: () => void };
  onExpire?: () => void;
};

type ToastContextValue = {
  toast: (message: string, options?: ToastOptions) => void;
};

const ToastContext = createContext<ToastContextValue | null>(null);

export function useToast(): ToastContextValue {
  const ctx = useContext(ToastContext);
  if (!ctx) throw new Error("useToast must be used inside <ToastProvider>");
  return ctx;
}

let nextId = 1;

export function ToastProvider({ children }: { children: React.ReactNode }) {
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const timers = useRef(new Map<number, ReturnType<typeof setTimeout>>());

  const finish = useCallback((id: number, runExpire: boolean) => {
    const timer = timers.current.get(id);
    if (timer) clearTimeout(timer);
    timers.current.delete(id);
    setToasts((cur) => {
      const item = cur.find((t) => t.id === id);
      if (item && runExpire) item.onExpire?.();
      return cur.filter((t) => t.id !== id);
    });
  }, []);

  const toast = useCallback(
    (message: string, options?: ToastOptions) => {
      const id = nextId++;
      const item: ToastItem = {
        id,
        message,
        kind: options?.kind ?? "success",
        action: options?.action,
        onExpire: options?.onExpire,
      };
      // An undo toast is how a delete is confirmed here (there is no dialog):
      // the click that raised it IS the confirmation, so the delete sounds
      // now, from the person's own hand, rather than six seconds later when
      // the commit lands out of sight. Every other toast is silent; its
      // glyph plays once instead.
      if (item.action && item.onExpire) iconSound(Delete);
      setToasts((cur) => {
        // Stack caps at 3: anything evicted must still run its deferred
        // commit — silently dropping an undo-delete toast would leave the
        // row hidden locally but alive on the server. Timer-map guard keeps
        // this idempotent if React re-runs the updater.
        for (const t of cur.slice(0, -2)) {
          const timer = timers.current.get(t.id);
          if (timer) {
            clearTimeout(timer);
            timers.current.delete(t.id);
            if (t.onExpire) setTimeout(t.onExpire, 0);
          }
        }
        return [...cur.slice(-2), item];
      });
      const duration = options?.duration ?? (options?.action ? 6000 : 4000);
      timers.current.set(
        id,
        setTimeout(() => finish(id, true), duration),
      );
    },
    [finish],
  );

  const value = useMemo(() => ({ toast }), [toast]);

  return (
    <ToastContext.Provider value={value}>
      {children}
      <div
        aria-live="polite"
        className="pointer-events-none fixed inset-x-0 bottom-4 z-[70] flex flex-col items-center gap-2 px-4"
      >
        <AnimatePresence initial={false}>
          {toasts.map((t) => (
            <motion.div
              key={t.id}
              layout
              // Transitions.dev toast timing on Operate's EASE: it rises,
              // sharpens and settles over 350ms, and leaves over 250ms,
              // both scaled by the person's motion setting.
              initial={{ opacity: 0, y: 16, scale: 0.97, filter: "blur(2px)" }}
              // The Amicro error shake: a refusal arrives and SHAKES ITS
              // HEAD, which reads across the room where a red icon needs a
              // second look. Successes keep the plain rise.
              animate={
                t.kind === "error"
                  ? { opacity: 1, y: 0, scale: 1, filter: "blur(0px)", x: [0, -10, 10, -8, 8, -4, 4, 0] }
                  : { opacity: 1, y: 0, scale: 1, filter: "blur(0px)" }
              }
              exit={{
                opacity: 0,
                y: 8,
                scale: 0.97,
                filter: "blur(2px)",
                transition: { duration: scaled(250) / 1000, ease: EASE },
              }}
              transition={
                t.kind === "error"
                  ? { duration: scaled(350) / 1000, ease: EASE, x: { duration: scaled(500) / 1000 } }
                  : { duration: scaled(350) / 1000, ease: EASE }
              }
              className="pointer-events-auto flex max-w-md items-center gap-2.5 rounded-lg border border-border bg-popover py-2 pl-4 pr-2 text-sm text-popover-foreground shadow-lg"
            >
              {t.kind === "success" ? (
                <SavedGlyph />
              ) : t.kind === "error" ? (
                <DismissCircle animate="none" className="size-4 flex-shrink-0 text-destructive" />
              ) : (
                <Info animate="none" className="size-4 flex-shrink-0 text-muted-foreground" />
              )}
              <span className="min-w-0 flex-1 [display:-webkit-box] [-webkit-box-orient:vertical] [-webkit-line-clamp:2] overflow-hidden">
                {t.message}
              </span>
              {t.action ? (
                // Undoable deferred action: the only controls are Undo (cancel
                // the commit) or letting it auto-expire (commit). No separate X
                // — a reflexive dismiss must never silently confirm a delete.
                <button
                  type="button"
                  onClick={() => {
                    t.action?.onClick();
                    finish(t.id, false);
                  }}
                  className="flex-shrink-0 rounded-full px-3 py-1 font-semibold underline-offset-2 hover:bg-accent hover:underline"
                >
                  {t.action.label}
                </button>
              ) : (
                <button
                  type="button"
                  aria-label="Dismiss"
                  onClick={() => finish(t.id, true)}
                  className="inline-flex size-7 flex-shrink-0 items-center justify-center rounded-full text-muted-foreground opacity-70 hover:bg-accent hover:opacity-100"
                >
                  <Dismiss className="size-3.5" />
                </button>
              )}
            </motion.div>
          ))}
        </AnimatePresence>
      </div>
    </ToastContext.Provider>
  );
}

// A success toast's check plays once as it lands ("Saved", an agent's first
// connection): the receipt moving is what makes it read as news.
function SavedGlyph() {
  const glyph = useRef<JiggiconHandle>(null);
  useEffect(() => playIcon(glyph.current), []);
  return (
    <CheckmarkCircle
      ref={glyph}
      animate="none"
      className="size-4 flex-shrink-0 text-positive"
    />
  );
}
