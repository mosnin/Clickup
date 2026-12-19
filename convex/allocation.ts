// Compare with the ordered dispatcher. This function has no authority to
// assign work. Each task consumes one slot. A successful augmenting path
// increases the count by one without dropping a previously selected task.
export type Choice = { taskRef: string; options: string[] };
export function matchWave(
  rows: Choice[],
  slots: ReadonlyMap<string, number>,
  limit: number,
) {
  if (
    rows.length > 100 ||
    !Number.isSafeInteger(limit) ||
    limit < 0 ||
    new Set(rows.map((r) => r.taskRef)).size !== rows.length ||
    [...slots.values()].some((n) => !Number.isSafeInteger(n) || n < 0)
  )
    return null;
  const held = new Map<string, number[]>();
  const choices = new Map<number, string>();
  function place(i: number, seen: Set<string>): boolean {
    for (const agent of rows[i].options) {
      const count = slots.get(agent) ?? 0;
      if (!count || seen.has(agent)) continue;
      seen.add(agent);
      const owners = held.get(agent) ?? [];
      if (owners.length < count) {
        owners.push(i);
        held.set(agent, owners);
        choices.set(i, agent);
        return true;
      }
      for (let j = 0; j < owners.length; j++) {
        if (place(owners[j], seen)) {
          owners[j] = i;
          choices.set(i, agent);
          return true;
        }
      }
    }
    return false;
  }
  // Preserve queue priority when the policy caps coverage. Prefer existing
  // owners in each row. A tie is resolved in caller supplied order.
  for (let i = 0; i < rows.length && choices.size < limit; i++)
    place(i, new Set());
  return rows.flatMap(({ taskRef }, i) => {
    const agentId = choices.get(i);
    return agentId === undefined ? [] : [{ taskRef, agentId }];
  });
}
