import type { Doc } from "./_generated/dataModel";

// An agent's last change to a task, as a person can put it back (ADR 0056).
// Pure, so the task page shows the control only while tasks.revertAgentChange
// would accept it, by the same rule.

/** The fields a person may put back after an agent changed them (ADR 0056). */
export const REVERTIBLE_FIELDS = ["title", "description", "statusId", "priority", "startDate", "dueDate", "assigneeClerkIds"] as const;
export type Revertible = (typeof REVERTIBLE_FIELDS)[number];

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** The before and after of the revertible fields `patch` changes, or null when it changes none of them. */
export function revertibleChange(
  task: Pick<Doc<"tasks">, Revertible>,
  patch: Record<string, unknown>,
): { before: Record<string, unknown>; after: Record<string, unknown> } | null {
  const before: Record<string, unknown> = {};
  const after: Record<string, unknown> = {};
  for (const f of REVERTIBLE_FIELDS) {
    if (!(f in patch) || same(task[f], patch[f])) continue;
    before[f] = task[f] ?? null;
    after[f] = patch[f] ?? null;
  }
  return Object.keys(after).length ? { before, after } : null;
}

/** Whether the task still shows exactly what the agent left: otherwise someone moved on and putting it back would clobber them. */
export function stillAsAgentLeft(task: Pick<Doc<"tasks">, Revertible>, after: Record<string, unknown>): boolean {
  return Object.entries(after).every(([f, v]) => (REVERTIBLE_FIELDS as readonly string[]).includes(f) && same(task[f as Revertible], v));
}

/** The task's last agent change, while a person can still put it back; null otherwise. */
export function revertibleAgentChange(
  task: Pick<Doc<"tasks">, Revertible | "agentChange">,
): { agentId: string; at: number } | null {
  const c = task.agentChange as { agentId: string; at: number; after: Record<string, unknown> } | undefined;
  return c && stillAsAgentLeft(task, c.after) ? { agentId: c.agentId, at: c.at } : null;
}
