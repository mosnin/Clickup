// Pure selection for a single wake. Claims, evidence and leases remain in
// the engineering ledger. This process cannot authorize or schedule work.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const text = (x) => typeof x === "string" && x.trim().length > 0;
export function select(
  { items, leaseUntil = 0, stagnant = 0, head, observedHead },
  now = Date.now(),
) {
  if (
    !Number.isSafeInteger(now) ||
    !Number.isSafeInteger(leaseUntil) ||
    !Number.isSafeInteger(stagnant) ||
    stagnant < 0
  )
    throw Error("Invalid ledger clock or progress counter");
  if (leaseUntil > now) return { state: "busy", ids: [] };
  if (!text(head) || observedHead !== head)
    return { state: "reconcile", ids: [] };
  if (
    !Array.isArray(items) ||
    new Set(items.map((t) => t.id)).size !== items.length
  )
    throw Error("Missing or duplicate item");
  const complete = new Set();
  for (const t of items) {
    if (
      !text(t.id) ||
      !Array.isArray(t.needs) ||
      !t.needs.every(text) ||
      !text(t.gate) ||
      !text(t.input) ||
      !["ready", "active", "blocked", "done"].includes(t.state)
    )
      throw Error("Incomplete work item");
    if (t.state === "done") {
      if (!text(t.proof) || t.result !== "pass" || t.verifiedInput !== t.input)
        return { state: "reconcile", ids: [] };
      complete.add(t.id);
    }
    if (t.state === "blocked" && !text(t.blockedInput))
      throw Error("Missing blocker evidence");
  }
  if (
    items.some(
      (t) => t.state === "done" && t.needs.some((id) => !complete.has(id)),
    )
  )
    return { state: "reconcile", ids: [] };
  if (complete.size === items.length) return { state: "complete", ids: [] };
  const ready = items.filter(
    (t) =>
      !complete.has(t.id) &&
      t.needs.every((id) => complete.has(id)) &&
      (t.state !== "blocked" || t.blockedInput !== t.input),
  );
  if (!ready.length) return { state: "escalate", ids: [] };
  const rank = (t) => (t.state === "active" ? 0 : t.safety ? 1 : 2);
  ready.sort((a, b) => rank(a) - rank(b));
  const candidates =
    stagnant >= 2 ? ready.filter((t) => t.newExperiment === true) : ready;
  if (!candidates.length) return { state: "change_experiment", ids: [] };
  const ids = candidates.slice(0, 3).map((t) => t.id);
  return { state: "claim", ids };
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  console.log(JSON.stringify(select(JSON.parse(readFileSync(0, "utf8")))));
}
