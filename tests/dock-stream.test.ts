import { describe, expect, it } from "vitest";
import {
  EMPTY_DOCK,
  applyDecision,
  applyEvent,
  dockRows,
  fromLists,
  keepThread,
  parseFrames,
  readDecision,
  type DockAgent,
  type DockCard,
  type DockEvent,
  type DockSuggestion,
} from "@/lib/dock-stream";

// The specialist dock's stream, read the way the browser reads it: SSE text
// in arbitrary chunks, `event: dock` frames, a state first and changes after.

const agent = (name: string, over: Partial<DockAgent> = {}): DockAgent => ({
  urn: `urn:admetos:agents:agent:${name}`,
  agentId: `agt_${name}`,
  name,
  home: { app: name },
  kind: "specialist",
  avatarSeed: name,
  presence: "idle",
  needsYou: 0,
  pinned: false,
  ...over,
});
const card = (id: string, agentUrn: string): DockCard => ({
  id,
  agentUrn,
  kind: "brief",
  title: `Card ${id}`,
  body: "Something noticed",
  createdAt: "2026-12-08T00:00:00Z",
});
const suggestion = (id: string, agentUrn: string, status: DockSuggestion["status"] = "pending"): DockSuggestion => ({
  id,
  agentUrn,
  title: `Suggestion ${id}`,
  reason: "Because",
  tool: "create_task",
  argumentHash: "h",
  status,
  createdAt: "2026-12-08T00:00:00Z",
  expiresAt: "2026-12-09T00:00:00Z",
});
const frame = (e: DockEvent) => `event: dock\ndata: ${JSON.stringify(e)}\n\n`;

const operate = agent("operate");
const podium = agent("podium", { pinned: true });
const govern = agent("govern");

describe("parseFrames", () => {
  it("reads whole frames and keeps an unfinished one for the next chunk", () => {
    const text = frame({ t: "card.removed", id: "c1" }) + frame({ t: "card.removed", id: "c2" });
    const cut = text.length - 7;
    const first = parseFrames(text.slice(0, cut));
    expect(first.events).toEqual([{ t: "card.removed", id: "c1" }]);
    const second = parseFrames(first.rest + text.slice(cut));
    expect(second.events).toEqual([{ t: "card.removed", id: "c2" }]);
    expect(second.rest).toBe("");
  });

  it("survives a split in any place", () => {
    const text =
      ": keepalive\n\n" +
      frame({ t: "agent.removed", urn: "u1" }) +
      frame({ t: "end", reason: "expired" });
    for (let cut = 1; cut < text.length; cut += 1) {
      const a = parseFrames(text.slice(0, cut));
      const b = parseFrames(a.rest + text.slice(cut));
      expect([...a.events, ...b.events].map((e) => e.t)).toEqual(["agent.removed", "end"]);
    }
  });

  it("skips keepalives, other events and frames that are not JSON", () => {
    const text =
      ": keepalive\n\n" +
      "event: other\ndata: {\"t\":\"state\"}\n\n" +
      "event: dock\ndata: {not json\n\n" +
      "data: {\"t\":\"card.removed\",\"id\":\"x\"}\n\n" +
      frame({ t: "card.removed", id: "c1" });
    expect(parseFrames(text).events).toEqual([{ t: "card.removed", id: "c1" }]);
  });

  it("reads CRLF line endings and multi-line data", () => {
    const text = 'event: dock\r\ndata: {"t":"card.removed",\r\ndata: "id":"c9"}\r\n\r\n';
    expect(parseFrames(text).events).toEqual([{ t: "card.removed", id: "c9" }]);
  });
});

describe("applyEvent", () => {
  const listed = fromLists(
    [operate, podium, govern],
    [
      { kind: "card", at: "t", card: card("c1", operate.urn) },
      { kind: "suggestion", at: "t", suggestion: suggestion("s1", operate.urn) },
      { kind: "suggestion", at: "t", suggestion: suggestion("s0", operate.urn, "accepted") },
      {
        kind: "message",
        at: "t",
        agentUrn: operate.urn,
        threadId: "th1",
        message: { id: "m1", author: "agent", text: "Hi", at: "t" },
      },
    ],
  );

  it("starts from the lists, pending suggestions only", () => {
    expect(listed.suggestions.map((s) => s.id)).toEqual(["s1"]);
    expect(listed.cards.map((c) => c.id)).toEqual(["c1"]);
    expect(listed.messages).toHaveLength(1);
    expect(dockRows(listed).map((a) => a.name)).toEqual(["operate", "podium", "govern"]);
  });

  it("lets the state replace the dock's rows, cards and suggestions", () => {
    const working = { ...podium, presence: "working" as const };
    const next = applyEvent(listed, {
      t: "state",
      state: { agents: [working, operate], cards: [card("c2", podium.urn)], suggestions: [] },
    });
    // The dock's own order first, then the rest of the org.
    expect(dockRows(next).map((a) => a.name)).toEqual(["podium", "operate", "govern"]);
    expect(next.agents.find((a) => a.urn === podium.urn)!.presence).toBe("working");
    expect(next.cards.map((c) => c.id)).toEqual(["c2"]);
    expect(next.suggestions).toEqual([]);
    // Messages are not part of the state; the thread stays.
    expect(next.messages).toHaveLength(1);
  });

  it("applies changes against it", () => {
    let d = applyEvent(EMPTY_DOCK, { t: "state", state: { agents: [operate], cards: [], suggestions: [] } });
    d = applyEvent(d, { t: "agent.updated", agent: { ...operate, needsYou: 2 } });
    d = applyEvent(d, { t: "agent.updated", agent: govern });
    expect(d.agents.map((a) => [a.name, a.needsYou])).toEqual([["operate", 2], ["govern", 0]]);
    d = applyEvent(d, { t: "card.created", card: card("c1", operate.urn) });
    d = applyEvent(d, { t: "card.created", card: { ...card("c1", operate.urn), title: "Edited" } });
    expect(d.cards.map((c) => c.title)).toEqual(["Edited"]);
    d = applyEvent(d, { t: "suggestion.created", suggestion: suggestion("s1", operate.urn) });
    expect(d.suggestions).toHaveLength(1);
    // A suggestion that stopped being pending leaves.
    d = applyEvent(d, { t: "suggestion.created", suggestion: suggestion("s1", operate.urn, "expired") });
    expect(d.suggestions).toHaveLength(0);
    d = applyEvent(d, { t: "card.removed", id: "c1" });
    expect(d.cards).toEqual([]);
    d = applyEvent(d, { t: "agent.removed", urn: operate.urn });
    expect(dockRows(d).map((a) => a.name)).toEqual(["govern"]);
  });

  it("keeps a thread message once, newest first", () => {
    const m = (id: string) => ({ t: "thread.message" as const, agentUrn: operate.urn, threadId: "th", message: { id, author: "agent" as const, text: id, at: "t" } });
    let d = applyEvent(EMPTY_DOCK, m("a"));
    d = applyEvent(d, m("b"));
    d = applyEvent(d, m("a"));
    expect(d.messages.map((x) => x.message.id)).toEqual(["b", "a"]);
  });

  it("ignores `end` (the connection handles it)", () => {
    expect(applyEvent(listed, { t: "end", reason: "expired" })).toBe(listed);
  });
});

describe("keepThread", () => {
  it("carries this tab's thread across a reconnect without doubling it", () => {
    const msg = (id: string, at: string) => ({
      agentUrn: operate.urn,
      threadId: "th",
      message: { id, author: "agent" as const, text: id, at },
    });
    const held = { ...EMPTY_DOCK, messages: [msg("new", "2026-12-08T10:00:00Z"), msg("old", "2026-12-08T09:00:00Z")] };
    const fresh = { ...EMPTY_DOCK, messages: [msg("old", "2026-12-08T09:00:00Z")] };
    expect(keepThread(fresh, held).messages.map((m) => m.message.id)).toEqual(["new", "old"]);
    expect(keepThread(fresh, EMPTY_DOCK)).toBe(fresh);
  });
});

describe("deciding a suggestion", () => {
  const held = { ...suggestion("s1", operate.urn), entity: "urn:admetos:operate:task:t1" };
  const start = { ...EMPTY_DOCK, suggestions: [held] };

  it("reads the decide answer, unknown statuses as pending", () => {
    expect(readDecision({ id: "s1", status: "pending", waiting: { on: "admetos" } })).toEqual({ kind: "waiting", on: "admetos" });
    expect(readDecision({ status: "pending", waiting: { on: "product" } })).toEqual({ kind: "waiting", on: "product" });
    expect(readDecision({ status: "accepted" })).toEqual({ kind: "done" });
    expect(readDecision({ status: "rejected" })).toEqual({ kind: "done" });
    expect(readDecision({ status: "expired" }).kind).toBe("refused");
    expect(readDecision({ status: "failed" }).kind).toBe("refused");
    expect(readDecision({ status: "pending" })).toEqual({ kind: "pending" });
    expect(readDecision({ status: "queued_somewhere_new" })).toEqual({ kind: "pending" });
    expect(readDecision(null)).toEqual({ kind: "pending" });
  });

  it("moves an accepted, held suggestion to waiting until the agent's card for its record lands", () => {
    let d = applyDecision(start, held, { kind: "waiting", on: "admetos" });
    expect(d.suggestions).toEqual([]);
    expect(d.waiting).toEqual([{ suggestion: held, on: "admetos" }]);
    // The stream re-sending it does not ask again.
    d = applyEvent(d, { t: "suggestion.created", suggestion: held });
    expect(d.suggestions).toEqual([]);
    // A card about something else changes nothing; the card for its record ends it.
    d = applyEvent(d, { t: "card.created", card: { ...card("c1", operate.urn), focus: "urn:admetos:operate:task:other" } });
    expect(d.waiting).toHaveLength(1);
    d = applyEvent(d, { t: "card.created", card: { ...card("c2", operate.urn), focus: held.entity } });
    expect(d.waiting).toEqual([]);
  });

  it("also settles from a state, and survives a reconnect until then", () => {
    const waiting = applyDecision(start, held, { kind: "waiting", on: "product" });
    const relisted = keepThread({ ...EMPTY_DOCK, suggestions: [held] }, waiting);
    expect(relisted.waiting).toHaveLength(1);
    expect(relisted.suggestions).toEqual([]);
    const settled = applyEvent(waiting, {
      t: "state",
      state: { agents: [], cards: [{ ...card("c3", operate.urn), focus: held.entity }], suggestions: [] },
    });
    expect(settled.waiting).toEqual([]);
  });

  it("leaves a pending answer where it was, and drops a settled one", () => {
    expect(applyDecision(start, held, { kind: "pending" })).toBe(start);
    expect(applyDecision(start, held, { kind: "done" }).suggestions).toEqual([]);
  });

  it("keeps a suggestion whose status it does not know, as pending", () => {
    const odd = { ...suggestion("s9", operate.urn), status: "held_for_review" };
    const d = applyEvent(EMPTY_DOCK, { t: "suggestion.created", suggestion: odd });
    expect(d.suggestions.map((x) => x.id)).toEqual(["s9"]);
  });
});
