import { describe, expect, it } from "vitest";
import type { Doc } from "../convex/_generated/dataModel";
import { revertibleAgentChange, revertibleChange } from "../convex/_agentChange";

/** The task page shows "Put back" by the rule tasks.revertAgentChange enforces (ADR 0056). */
describe("an agent's change a person can put back", () => {
  const task = (over: Partial<Doc<"tasks">>) => ({ title: "T", assigneeClerkIds: [], priority: "urgent", ...over }) as Doc<"tasks">;
  const change = { agentId: "agent_1", at: 5, before: { priority: "normal" }, after: { priority: "urgent" } };

  it("offers it while the task shows what the agent left", () => {
    expect(revertibleAgentChange(task({ agentChange: change }))).toEqual({ agentId: "agent_1", at: 5 });
  });

  it("not once someone changed it since, and not without a change", () => {
    expect(revertibleAgentChange(task({ agentChange: change, priority: "low" }))).toBeNull();
    expect(revertibleAgentChange(task({}))).toBeNull();
  });

  it("records only the revertible fields a patch changes", () => {
    expect(revertibleChange(task({ priority: "normal" }), { priority: "urgent", title: "T", milestone: true })).toEqual({ before: { priority: "normal" }, after: { priority: "urgent" } });
    expect(revertibleChange(task({}), { title: "T" })).toBeNull();
  });
});
