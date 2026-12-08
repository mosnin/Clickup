"use client";

import { forwardRef } from "react";
import type { JiggiconHandle } from "jiggicons-react";
import { motion } from "motion/react";
import { Checkmark } from "@/components/jiggicons";
import { cn } from "@/lib/utils";

// The tick inside a task's round completion button: list rows, table rows,
// subtasks and the peek all draw the same one.
//
// It springs in when the task is done and out when it is reopened, whoever
// did it. Its motion and sound play only from the hand that completed it:
// the caller calls `playIcon(ref.current)` after its own completion lands, so a
// teammate or an agent closing a task elsewhere never makes your screen
// chirp. Always rendered (scaled to nothing when open) so the ref has an
// element to play.
export const CompletionTick = forwardRef<
  JiggiconHandle,
  { done: boolean; className?: string }
>(function CompletionTick({ done, className }, ref) {
  return (
    <motion.span
      aria-hidden
      initial={false}
      animate={{ scale: done ? 1 : 0, opacity: done ? 1 : 0 }}
      transition={{ type: "spring", stiffness: 500, damping: 22 }}
      className={cn("inline-flex size-3 text-white", className)}
    >
      <Checkmark ref={ref} variant="solid" animate="none" sound className="size-full" />
    </motion.span>
  );
});
