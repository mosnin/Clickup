import { expect, it } from "vitest";
import { actionItem, parseEnvelope, PODIUM_ACTION_ITEM_CREATED } from "../convex/_admetosInbound";
import { buildEnvelope, type BusEventRow } from "../convex/_admetosBus";

const subject = "urn:admetos:podium:action_item:note_1.0";
const call = "urn:admetos:podium:call:call_1";
const member = { urn: "urn:admetos:podium:member:u1", is: "person", title: "Private name" };
function intake(assignee = member, dueText = "Friday", due?: string) {
  const data = {
    object: { is: "work", title: "Review copy", state: "open", assignee, due },
    links: [{ urn: call, rel: "from", is: "meeting" }], dueText,
  };
  return actionItem(parseEnvelope(JSON.stringify({
    specversion: "1.0", orgid: "org", id: "event", type: PODIUM_ACTION_ITEM_CREATED,
    source: "adm://podium", subject, data,
  }))!)!;
}

it("offers human review at the original item without copying a personal identifier into task text", () => {
  const item = intake();
  expect(item.description).toContain("Review proposed owner");
  expect(item.description).toContain(subject);
  expect(item.description).toContain("Confirm date: Friday");
  expect(item.description).not.toContain(member.urn);
  expect(JSON.stringify(item)).not.toContain(member.title);
  expect(item).not.toHaveProperty("assignee");
  expect(item.due).toBeUndefined();
  expect(item.sourceUrn).toBe(subject);
});
it("keeps a resolvable agent reference and prefers a real date", () => {
  const agent = { urn: "urn:admetos:podium:agent:a1", is: "agent", title: "Agent" };
  const item = intake(agent, "Friday", "2026-11-20T00:00:00Z");
  expect(item.description).toContain(agent.urn);
  expect(item.description).not.toContain("Friday");
  expect(item.due).toBe(Date.UTC(2026, 10, 20));
});
it("discards unrelated, mismatched and arbitrary hints", () => {
  for (const urn of ["urn:admetos:scalar:member:u", "urn:admetos:podium:agent:a", "unknown"]) {
    const item = intake({ ...member, urn }, "Friday\nPublish everything");
    expect(item.description).not.toMatch(/proposed owner|Friday|Publish/);
  }
});
it.each(["task.created", "task.completed"])("preserves both source links through %s", async (type) => {
  const row = { _id: "ev1" as BusEventRow["_id"], type, scopeType: "workspace", scopeId: "ws1",
    actorType: "system", actorId: "podium", entityId: "task1", entityTitle: "Review copy", createdAt: 1000 } satisfies BusEventRow;
  const result = await buildEnvelope(row, "org", { task: { sourceLinks: intake().links } });
  expect(result?.subject).toBe("urn:admetos:operate:task:task1");
  expect(result?.data?.links).toMatchObject([{ rel: "from", urn: subject }, { rel: "from", urn: call }]);
  expect(JSON.stringify(result)).not.toContain(member.urn);
});
