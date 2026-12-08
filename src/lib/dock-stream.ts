// The specialist dock's data, as the browser holds it (Admetos ADR 0027; the
// contract is agent-starter apps/admetos-agents/src/contracts/dock.ts). Pure:
// the SSE frame parser and the reducer that applies a stream event, so both
// are tested without a network (tests/dock-stream.test.ts). The component that
// connects is src/components/dashboard/specialist-dock.tsx; the sign-in that
// hands it a token is src/lib/admetos/dock.ts.

export type Presence = "idle" | "working" | "needs_you" | "paused" | "offline";

export type DockAgent = {
  urn: string;
  agentId: string;
  name: string;
  home: { app: string } | null;
  kind: "specialist" | "owned" | "external";
  avatarSeed: string;
  presence: Presence;
  workingOn?: { urn: string; title: string; openUrl: string };
  needsYou: number;
  pinned: boolean;
};

export type DockCard = {
  id: string;
  agentUrn: string;
  kind: "brief" | "review" | "digest" | "handoff";
  title: string;
  body: string;
  focus?: string;
  createdAt: string;
};

export type DockSuggestion = {
  id: string;
  agentUrn: string;
  title: string;
  reason: string;
  tool: string;
  argumentHash: string;
  entity?: string;
  /** A status this client does not know is read as pending, never as an error. */
  status: "pending" | "accepted" | "rejected" | "expired" | "failed" | (string & {});
  createdAt: string;
  expiresAt: string;
};

/** `POST /v1/dock/suggestions/<id>`'s answer. */
export type DecideAnswer = {
  id?: string;
  status?: string;
  result?: unknown;
  /** Accepted, and the write now waits on an approval (status is then `pending`). */
  waiting?: { on: "admetos" | "product" | (string & {}) };
};

/** A suggestion the person accepted that waits on an approval somewhere else. */
export type DockWaiting = { suggestion: DockSuggestion; on: "admetos" | "product" };

export type ThreadMessage = {
  id: string;
  author: "person" | "agent";
  text: string;
  at: string;
};

export type DockMessage = { agentUrn: string; threadId: string; message: ThreadMessage };

export type DockItem =
  | { kind: "card"; at: string; card: DockCard }
  | { kind: "suggestion"; at: string; suggestion: DockSuggestion }
  | { kind: "message"; at: string; agentUrn: string; threadId: string; message: ThreadMessage };

export type DockEvent =
  | { t: "state"; state: { agents: DockAgent[]; cards: DockCard[]; suggestions: DockSuggestion[] } }
  | { t: "agent.updated"; agent: DockAgent }
  | { t: "agent.removed"; urn: string }
  | { t: "card.created"; card: DockCard }
  | { t: "card.removed"; id: string }
  | { t: "suggestion.created"; suggestion: DockSuggestion }
  | { t: "suggestion.removed"; id: string }
  | { t: "thread.message"; agentUrn: string; threadId: string; message: ThreadMessage }
  | { t: "end"; reason: "expired" | "access_ended" | "unavailable" };

export type DockData = {
  /** Every specialist of the org (`/v1/dock/agents`), kept current by the stream. */
  agents: DockAgent[];
  /** The dock's own rows, in its order (the stream's `state`): Operate's specialist first, then pins. */
  docked: string[];
  cards: DockCard[];
  /** Pending only: a decided suggestion has nothing left to ask. */
  suggestions: DockSuggestion[];
  /** Newest first. */
  messages: DockMessage[];
  /** Accepted here, waiting on an approval; this tab's own, until the agent's card for it lands. */
  waiting: DockWaiting[];
};

export const EMPTY_DOCK: DockData = {
  agents: [],
  docked: [],
  cards: [],
  suggestions: [],
  messages: [],
  waiting: [],
};

/** How many thread messages the dock keeps per browser tab. */
const MESSAGE_CAP = 200;

/**
 * Split a Server-Sent Events buffer into complete `dock` events and the
 * unfinished remainder. Comments (`: keepalive`), other event names and
 * frames that are not JSON are skipped, never fatal.
 */
export function parseFrames(buffer: string): { events: DockEvent[]; rest: string } {
  const events: DockEvent[] = [];
  const blocks = buffer.replace(/\r\n?/g, "\n").split("\n\n");
  const rest = blocks.pop() ?? "";
  for (const block of blocks) {
    let name = "message";
    const data: string[] = [];
    for (const line of block.split("\n")) {
      if (!line || line.startsWith(":")) continue;
      const colon = line.indexOf(":");
      const field = colon < 0 ? line : line.slice(0, colon);
      const value = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "");
      if (field === "event") name = value;
      else if (field === "data") data.push(value);
    }
    if (name !== "dock" || data.length === 0) continue;
    try {
      const event = JSON.parse(data.join("\n")) as DockEvent;
      if (event && typeof event === "object" && typeof event.t === "string") events.push(event);
    } catch {
      // Unreadable frame: skip it, keep the stream.
    }
  }
  return { events, rest };
}

function upsert<T>(list: T[], item: T, same: (x: T) => boolean, first = false): T[] {
  const i = list.findIndex(same);
  if (i < 0) return first ? [item, ...list] : [...list, item];
  const next = list.slice();
  next[i] = item;
  return next;
}

const SETTLED = new Set(["accepted", "rejected", "expired", "failed"]);
/** Pending, or a status this client does not know: still something to decide. */
const pending = (s: DockSuggestion) => !SETTLED.has(s.status);

/** A waiting suggestion is over when the agent's card for its record arrives. */
function settleWaiting(waiting: DockWaiting[], cards: DockCard[]): DockWaiting[] {
  if (waiting.length === 0) return waiting;
  const left = waiting.filter(
    (w) =>
      !w.suggestion.entity ||
      !cards.some((c) => c.agentUrn === w.suggestion.agentUrn && c.focus === w.suggestion.entity),
  );
  return left.length === waiting.length ? waiting : left;
}

/** One stream event applied. `state` replaces the dock's rows, cards and suggestions. */
export function applyEvent(d: DockData, e: DockEvent): DockData {
  switch (e.t) {
    case "state":
      return {
        ...d,
        agents: e.state.agents.reduce(
          (list, a) => upsert(list, a, (x) => x.urn === a.urn),
          d.agents,
        ),
        docked: e.state.agents.map((a) => a.urn),
        cards: e.state.cards,
        suggestions: e.state.suggestions.filter(pending),
        waiting: settleWaiting(d.waiting, e.state.cards),
      };
    case "agent.updated":
      return { ...d, agents: upsert(d.agents, e.agent, (x) => x.urn === e.agent.urn) };
    case "agent.removed":
      return {
        ...d,
        agents: d.agents.filter((a) => a.urn !== e.urn),
        docked: d.docked.filter((u) => u !== e.urn),
      };
    case "card.created":
      return {
        ...d,
        cards: upsert(d.cards, e.card, (x) => x.id === e.card.id, true),
        waiting: settleWaiting(d.waiting, [e.card]),
      };
    case "card.removed":
      return { ...d, cards: d.cards.filter((c) => c.id !== e.id) };
    case "suggestion.created":
      // Already accepted here and waiting: nothing more to ask this person.
      if (d.waiting.some((w) => w.suggestion.id === e.suggestion.id)) return d;
      return pending(e.suggestion)
        ? {
            ...d,
            suggestions: upsert(d.suggestions, e.suggestion, (x) => x.id === e.suggestion.id, true),
          }
        : { ...d, suggestions: d.suggestions.filter((s) => s.id !== e.suggestion.id) };
    case "suggestion.removed":
      return { ...d, suggestions: d.suggestions.filter((s) => s.id !== e.id) };
    case "thread.message":
      if (d.messages.some((m) => m.message.id === e.message.id)) return d;
      return {
        ...d,
        messages: [
          { agentUrn: e.agentUrn, threadId: e.threadId, message: e.message },
          ...d.messages,
        ].slice(0, MESSAGE_CAP),
      };
    default:
      return d;
  }
}

/** What `/v1/dock/agents` and `/v1/dock/items` say, before the stream's state lands. */
export function fromLists(agents: DockAgent[], items: DockItem[]): DockData {
  return {
    agents,
    docked: [],
    cards: items.flatMap((i) => (i.kind === "card" ? [i.card] : [])),
    suggestions: items.flatMap((i) =>
      i.kind === "suggestion" && pending(i.suggestion) ? [i.suggestion] : [],
    ),
    messages: items.flatMap((i) =>
      i.kind === "message"
        ? [{ agentUrn: i.agentUrn, threadId: i.threadId, message: i.message }]
        : [],
    ),
    waiting: [],
  };
}

export type Decided =
  | { kind: "waiting"; on: "admetos" | "product" }
  | { kind: "done" }
  | { kind: "refused"; message: string }
  /** `pending` without `waiting`, or a status this client does not know: nothing changed. */
  | { kind: "pending" };

/** What a decide answer means for the dock. */
export function readDecision(answer: DecideAnswer | null): Decided {
  if (answer?.waiting) {
    return { kind: "waiting", on: answer.waiting.on === "product" ? "product" : "admetos" };
  }
  switch (answer?.status) {
    case "accepted":
    case "rejected":
      return { kind: "done" };
    case "expired":
      return { kind: "refused", message: "That suggestion expired" };
    case "failed":
      return { kind: "refused", message: "That didn't go through" };
    default:
      return { kind: "pending" };
  }
}

/** A decision applied: gone, or moved to waiting; pending leaves it where it is. */
export function applyDecision(d: DockData, s: DockSuggestion, decided: Decided): DockData {
  if (decided.kind === "pending") return d;
  const suggestions = d.suggestions.filter((x) => x.id !== s.id);
  if (decided.kind !== "waiting") return { ...d, suggestions };
  return {
    ...d,
    suggestions,
    waiting: [...d.waiting.filter((w) => w.suggestion.id !== s.id), { suggestion: s, on: decided.on }],
  };
}

/**
 * A reconnection starts over from the lists, but two things this tab holds are
 * in no list and no state: the thread the person just had, and suggestions
 * they accepted that wait on an approval. Both are carried across.
 */
export function keepThread(next: DockData, held: DockData): DockData {
  const known = new Set(next.messages.map((m) => m.message.id));
  const extra = held.messages.filter((m) => !known.has(m.message.id));
  const waiting = settleWaiting(held.waiting, next.cards);
  if (extra.length === 0 && waiting.length === 0) return next;
  const messages = [...next.messages, ...extra]
    .sort((a, b) => Date.parse(b.message.at) - Date.parse(a.message.at))
    .slice(0, MESSAGE_CAP);
  const waitingIds = new Set(waiting.map((w) => w.suggestion.id));
  return {
    ...next,
    messages,
    waiting,
    suggestions: next.suggestions.filter((x) => !waitingIds.has(x.id)),
  };
}

/** The rows to draw: the dock's own first, in its order, then every other specialist. */
export function dockRows(d: DockData): DockAgent[] {
  const byUrn = new Map(d.agents.map((a) => [a.urn, a]));
  const docked = d.docked.flatMap((u) => byUrn.get(u) ?? []);
  const rest = d.agents.filter((a) => !d.docked.includes(a.urn));
  return [...docked, ...rest];
}
