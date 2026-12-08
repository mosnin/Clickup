import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { DashboardShell, resetHarness, toastCalls } from "./harness";
import type { DockAgent, DockEvent, DockSuggestion } from "@/lib/dock-stream";

// The specialist dock's connection, against a fake agent layer: Operate's
// token route, the two lists, and a stream this file writes into. What it
// proves is the reconnect contract: on `end`, a fresh token and a new state
// that REPLACES the old one.

const { SpecialistDock } = await import("@/components/dashboard/specialist-dock");

const ORG = "org_acme";
const AGENTS = "https://agents.test";
const URN = "urn:admetos:agents:agent:operate";

const operate: DockAgent = {
  urn: URN,
  agentId: "agt_operate",
  name: "Operate",
  home: { app: "operate" },
  kind: "specialist",
  avatarSeed: "operate",
  presence: "idle",
  needsYou: 0,
  pinned: false,
};
const podium: DockAgent = { ...operate, urn: "urn:admetos:agents:agent:podium", agentId: "agt_podium", name: "Podium", avatarSeed: "podium", pinned: true };
const suggestion: DockSuggestion = {
  id: "sg_1",
  agentUrn: URN,
  title: "Create three follow-up tasks",
  reason: "From yesterday's call",
  tool: "create_task",
  argumentHash: "h",
  status: "pending",
  createdAt: "2026-12-08T00:00:00Z",
  expiresAt: "2026-12-09T00:00:00Z",
};

type Seen = { url: string; method: string; auth: string | null; body: unknown };
let seen: Seen[] = [];
let tokens: Array<Record<string, unknown> | number> = [];
let streams: ReadableStreamDefaultController<Uint8Array>[] = [];
let summonAnswer: unknown = null;
let decideAnswer: unknown = { id: "sg_1", status: "accepted" };

const encoder = new TextEncoder();
const frame = (e: DockEvent) => encoder.encode(`event: dock\ndata: ${JSON.stringify(e)}\n\n`);
const token = (n: number) => ({
  signedIn: true,
  org: ORG,
  url: AGENTS,
  accessToken: `at_${n}`,
  expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
});

beforeEach(() => {
  resetHarness();
  seen = [];
  streams = [];
  tokens = [token(1), token(2), token(3)];
  summonAnswer = null;
  decideAnswer = { id: "sg_1", status: "accepted" };
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    seen.push({
      url,
      method: init?.method ?? "GET",
      auth: headers.get("authorization"),
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    });
    const json = (b: unknown, status = 200) =>
      new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
    if (url === "/api/auth/admetos/dock/token") {
      const next = tokens.shift() ?? { error: "none" };
      return typeof next === "number" ? json({ error: "x" }, next) : json(next);
    }
    if (url === `${AGENTS}/v1/dock/agents`) return json({ org: ORG, agents: [operate, podium] });
    if (url === `${AGENTS}/v1/dock/items`) return json({ org: ORG, person: "usr_ada", items: [] });
    if (url === `${AGENTS}/v1/dock/stream?app=operate`) {
      return new Response(
        new ReadableStream<Uint8Array>({ start: (c) => void streams.push(c) }),
        { headers: { "content-type": "text/event-stream" } },
      );
    }
    if (url === `${AGENTS}/v1/dock/summon`) return json(summonAnswer);
    if (url.startsWith(`${AGENTS}/v1/dock/suggestions/`)) return json(decideAnswer);
    return json({ error: "not_found" }, 404);
  });
});

function mount(orgIds: string[] = [ORG]) {
  return render(
    <DashboardShell>
      <SpecialistDock orgIds={orgIds} />
    </DashboardShell>,
  );
}

describe("the specialist dock", () => {
  it("is absent, and asks for nothing, when no workspace mirrors an org", async () => {
    const { container } = mount([]);
    await act(async () => {});
    expect(container.textContent).toBe("");
    expect(seen).toEqual([]);
  });

  it("is absent when the org signed in to is not one of the person's workspaces", async () => {
    tokens = [{ ...token(1), org: "org_other" }];
    const { container } = mount();
    await waitFor(() => expect(seen.length).toBe(1));
    expect(container.textContent).toBe("");
  });

  it("is absent when the deployment has no dock", async () => {
    tokens = [404];
    const { container } = mount();
    await waitFor(() => expect(seen.length).toBe(1));
    expect(container.textContent).toBe("");
  });

  it("offers to connect when signed out, back to this page", async () => {
    tokens = [{ signedIn: false, org: ORG }];
    mount();
    const link = await screen.findByRole("link", { name: "Connect specialists" });
    expect(link.getAttribute("href")).toMatch(/^\/api\/auth\/admetos\/dock\/login\?next=%2F/);
  });

  it("goes live, and on `end` reconnects with a fresh token and replaces the state", async () => {
    mount();
    await waitFor(() => expect(streams).toHaveLength(1));
    expect(seen.filter((s) => s.url.startsWith(AGENTS)).every((s) => s.auth === "Bearer at_1")).toBe(true);

    await act(async () => {
      streams[0].enqueue(encoder.encode(": keepalive\n\n"));
      streams[0].enqueue(
        frame({
          t: "state",
          state: {
            agents: [{ ...operate, presence: "working", needsYou: 1, workingOn: { urn: "urn:x", title: "Billing migration", openUrl: "https://operate.test/x" } }, podium],
            cards: [],
            suggestions: [suggestion],
          },
        }),
      );
    });
    expect(await screen.findByText("Billing migration")).toBeTruthy();
    expect(screen.getByText("1")).toBeTruthy();

    await act(async () => {
      streams[0].enqueue(frame({ t: "end", reason: "expired" }));
    });
    await waitFor(() => expect(streams).toHaveLength(2));
    const tokenAsks = seen.filter((s) => s.url === "/api/auth/admetos/dock/token");
    expect(tokenAsks).toHaveLength(2);
    expect(seen.at(-1)!.auth).toBe("Bearer at_2");

    await act(async () => {
      streams[1].enqueue(frame({ t: "state", state: { agents: [podium, operate], cards: [], suggestions: [] } }));
    });
    await waitFor(() => expect(screen.queryByText("Billing migration")).toBeNull());
    const first = screen.getByRole("button", { name: "Podium" });
    const second = screen.getByRole("button", { name: "Operate" });
    expect(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("summons an agent and decides a suggestion with the person token", async () => {
    mount();
    await waitFor(() => expect(streams).toHaveLength(1));
    await act(async () => {
      streams[0].enqueue(frame({ t: "state", state: { agents: [operate], cards: [], suggestions: [suggestion] } }));
    });
    fireEvent.click(await screen.findByRole("button", { name: "Operate" }));

    fireEvent.click(screen.getByRole("button", { name: "Accept" }));
    await waitFor(() => expect(screen.queryByText(suggestion.title)).toBeNull());
    const decide = seen.find((s) => s.url.endsWith("/v1/dock/suggestions/sg_1"))!;
    expect(decide).toMatchObject({ method: "POST", auth: "Bearer at_1", body: { outcome: "accept" } });

    summonAnswer = {
      threadId: "th_1",
      messages: [
        { id: "m1", author: "person", text: "What's blocked?", at: "t" },
        { id: "m2", author: "agent", text: "Two tasks wait on review.", at: "t" },
      ],
      delegations: [],
    };
    const box = screen.getByRole("textbox", { name: "Ask Operate" });
    fireEvent.change(box, { target: { value: "What's blocked?" } });
    fireEvent.keyDown(box, { key: "Enter" });
    expect(await screen.findByText("Two tasks wait on review.")).toBeTruthy();
    const summon = seen.find((s) => s.url.endsWith("/v1/dock/summon"))!;
    expect(summon.auth).toBe("Bearer at_1");
    expect(summon.body).toMatchObject({ agent: URN, text: "What's blocked?" });
    expect(String((summon.body as { clientId: string }).clientId).length).toBeGreaterThanOrEqual(8);
    expect((box as HTMLTextAreaElement).value).toBe("");
  });

  it("says a refused summon out loud", async () => {
    mount();
    await waitFor(() => expect(streams).toHaveLength(1));
    await act(async () => {
      streams[0].enqueue(frame({ t: "state", state: { agents: [operate], cards: [], suggestions: [] } }));
    });
    fireEvent.click(await screen.findByRole("button", { name: "Operate" }));
    summonAnswer = { threadId: "th", messages: [], delegations: [], refused: { code: "paused", message: "Operate is paused" } };
    const box = screen.getByRole("textbox", { name: "Ask Operate" });
    fireEvent.change(box, { target: { value: "Hello" } });
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(toastCalls.at(-1)).toMatchObject({ message: "Operate is paused", opts: { kind: "error" } }));
  });

  it("shows an accepted suggestion waiting on an approval, without buttons, until its card lands", async () => {
    const held = { ...suggestion, entity: "urn:admetos:operate:task:t1" };
    decideAnswer = { id: "sg_1", status: "pending", waiting: { on: "admetos" } };
    mount();
    await waitFor(() => expect(streams).toHaveLength(1));
    await act(async () => {
      streams[0].enqueue(frame({ t: "state", state: { agents: [operate], cards: [], suggestions: [held] } }));
    });
    fireEvent.click(await screen.findByRole("button", { name: "Operate" }));
    fireEvent.click(screen.getByRole("button", { name: "Accept" }));
    expect(await screen.findByText("Waiting for approval in Admetos")).toBeTruthy();
    expect(screen.getByText(held.title)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Accept" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Decline" })).toBeNull();
    expect(toastCalls).toEqual([]);

    await act(async () => {
      streams[0].enqueue(
        frame({
          t: "card.created",
          card: { id: "cd_9", agentUrn: URN, kind: "handoff", title: "Created 3 tasks", body: "Approved in Admetos.", focus: held.entity, createdAt: "t" },
        }),
      );
    });
    expect(await screen.findByText("Created 3 tasks")).toBeTruthy();
    expect(screen.queryByText("Waiting for approval in Admetos")).toBeNull();
  });

  it("says in Operate when the product's own rails hold it", async () => {
    decideAnswer = { id: "sg_1", status: "pending", waiting: { on: "product" } };
    mount();
    await waitFor(() => expect(streams).toHaveLength(1));
    await act(async () => {
      streams[0].enqueue(frame({ t: "state", state: { agents: [operate], cards: [], suggestions: [suggestion] } }));
    });
    fireEvent.click(await screen.findByRole("button", { name: "Operate" }));
    fireEvent.click(screen.getByRole("button", { name: "Accept" }));
    expect(await screen.findByText("Waiting for approval in Operate")).toBeTruthy();
  });

  it("treats a status it does not know as pending, not as an error", async () => {
    decideAnswer = { id: "sg_1", status: "something_new" };
    mount();
    await waitFor(() => expect(streams).toHaveLength(1));
    await act(async () => {
      streams[0].enqueue(frame({ t: "state", state: { agents: [operate], cards: [], suggestions: [suggestion] } }));
    });
    fireEvent.click(await screen.findByRole("button", { name: "Operate" }));
    fireEvent.click(screen.getByRole("button", { name: "Accept" }));
    await waitFor(() => expect(seen.some((x) => x.url.endsWith("/v1/dock/suggestions/sg_1"))).toBe(true));
    await act(async () => {});
    expect(screen.getByRole("button", { name: "Accept" })).toBeTruthy();
    expect(toastCalls).toEqual([]);
  });
});
