"use client";

// The specialist dock: the org's Admetos specialists in the Work sidebar, live.
//
// Operate's server only signs the person in with the agent layer and hands
// this tab a five-minute person token (src/lib/admetos/dock.ts); everything
// else is the browser talking to the agent layer directly, as its contract
// says: `/v1/dock/agents` and `/v1/dock/items` fill the dock, `/v1/dock/stream`
// keeps it live (read with fetch, because it needs the bearer header
// EventSource cannot send; the frames are parsed in src/lib/dock-stream.ts),
// and summon, decide and dismiss act.
//
// Absent, not broken: with no AGENTS_PUBLIC_URL, no Admetos sign-in, or no
// workspace of the person's that mirrors the org, it renders nothing at all.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowUp, Checkmark, Dismiss, PlugConnected } from "@/components/jiggicons";
import { iconSound } from "@/lib/sound";
import { ActorGlyph } from "@/components/appearance/actor-glyph";
import { PresenceDot } from "@/components/motion";
import { useToast } from "@/components/toast";
import { Button } from "@/components/ui/button";
import {
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarMenu,
  SidebarMenuBadge,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebar,
} from "@/components/ui/sidebar";
import {
  EMPTY_DOCK,
  applyDecision,
  applyEvent,
  dockRows,
  fromLists,
  keepThread,
  parseFrames,
  readDecision,
  type DecideAnswer,
  type DockAgent,
  type DockCard,
  type DockData,
  type DockItem,
  type DockSuggestion,
  type ThreadMessage,
} from "@/lib/dock-stream";
import { cn } from "@/lib/utils";

export const DOCK_TOKEN_PATH = "/api/auth/admetos/dock/token";
const DOCK_LOGIN_PATH = "/api/auth/admetos/dock/login";
const DOCK_APP = "operate";

type Token = { url: string; accessToken: string; expiresAt: string; org: string };
type TokenAnswer =
  | { kind: "off" }
  | { kind: "signed_out"; org: string }
  | { kind: "token"; token: Token };

export type DockStatus = "off" | "signed_out" | "loading" | "on";

class DockError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const UNREACHABLE = "Couldn't reach your specialists";

/** Operate's own route: the token, or why there is none. Throws when it should be retried. */
async function askToken(): Promise<TokenAnswer> {
  const res = await fetch(DOCK_TOKEN_PATH, { method: "POST", cache: "no-store" });
  if (res.status === 404 || res.status === 401) return { kind: "off" };
  if (!res.ok) throw new DockError(res.status, UNREACHABLE);
  const body = (await res.json()) as
    | { signedIn: false; org: string }
    | ({ signedIn: true } & Token);
  return body.signedIn
    ? {
        kind: "token",
        token: {
          url: body.url,
          accessToken: body.accessToken,
          expiresAt: body.expiresAt,
          org: body.org,
        },
      }
    : { kind: "signed_out", org: body.org };
}

const wait = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => (clearTimeout(t), resolve()), { once: true });
  });

/**
 * The live connection. `orgIds` are the Admetos orgs the person's workspaces
 * mirror; empty means the dock never asks for anything.
 */
export function useDock(orgIds: readonly string[]) {
  const enabled = orgIds.length > 0;
  const orgKey = orgIds.join(",");
  const [status, setStatus] = useState<DockStatus>(enabled ? "loading" : "off");
  const [data, setData] = useState<DockData>(EMPTY_DOCK);
  const token = useRef<Token | null>(null);

  /** A token with more than a minute on it; Operate's route renews it. */
  const fresh = useCallback(async (): Promise<TokenAnswer> => {
    const held = token.current;
    if (held && Date.parse(held.expiresAt) - Date.now() > 60_000) {
      return { kind: "token", token: held };
    }
    const answer = await askToken();
    token.current = answer.kind === "token" ? answer.token : null;
    return answer;
  }, []);

  const call = useCallback(
    async <T,>(path: string, body: unknown): Promise<T> => {
      const answer = await fresh();
      if (answer.kind !== "token") throw new DockError(401, "Connect your specialists first");
      const t = answer.token;
      const res = await fetch(`${t.url}${path}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${t.accessToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(30_000),
      }).catch(() => null);
      if (!res) throw new DockError(0, UNREACHABLE);
      if (res.status === 401) token.current = null;
      const json = (await res.json().catch(() => null)) as
        | (T & { error?: string; message?: string })
        | null;
      if (!res.ok) {
        throw new DockError(res.status, json?.message ?? "Your specialists couldn't do that");
      }
      return json as T;
    },
    [fresh],
  );

  useEffect(() => {
    if (!enabled) return;
    const allowed = new Set(orgKey.split(","));
    const stop = new AbortController();
    let backoff = 1000;
    const retry = async () => {
      await wait(backoff, stop.signal);
      backoff = Math.min(backoff * 2, 30_000);
    };
    (async () => {
      while (!stop.signal.aborted) {
        let answer: TokenAnswer;
        try {
          answer = await fresh();
        } catch {
          await retry();
          continue;
        }
        // The org the person signed in to must be one of their workspaces'.
        const org = answer.kind === "token" ? answer.token.org : answer.kind === "signed_out" ? answer.org : null;
        if (answer.kind === "off" || !org || !allowed.has(org)) {
          setStatus("off");
          setData(EMPTY_DOCK);
          return;
        }
        if (answer.kind === "signed_out") {
          setStatus("signed_out");
          setData(EMPTY_DOCK);
          return;
        }
        const t = answer.token;
        const auth = { authorization: `Bearer ${t.accessToken}` };
        try {
          // Every (re)connection starts over: the lists, then the stream's
          // state replaces what it covers.
          const get = async <T,>(path: string): Promise<T> => {
            const res = await fetch(`${t.url}${path}`, { headers: auth, signal: stop.signal });
            if (res.status === 401) token.current = null;
            if (!res.ok) throw new DockError(res.status, UNREACHABLE);
            return (await res.json()) as T;
          };
          const [agents, items] = await Promise.all([
            get<{ agents: DockAgent[] }>("/v1/dock/agents"),
            get<{ items: DockItem[] }>("/v1/dock/items"),
          ]);
          // Updates are functional throughout, so a summon or a decision that
          // lands between two frames is never overwritten by the next one.
          const listed = fromLists(agents.agents, items.items);
          setData((d) => keepThread(listed, d));
          setStatus("on");
          const res = await fetch(`${t.url}/v1/dock/stream?app=${DOCK_APP}`, {
            headers: { ...auth, accept: "text/event-stream" },
            signal: stop.signal,
          });
          if (res.status === 401) token.current = null;
          if (!res.ok || !res.body) throw new DockError(res.status, UNREACHABLE);
          const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
          let buffer = "";
          let ended = false;
          while (!ended) {
            const { value, done } = await reader.read();
            if (done) break;
            const parsed = parseFrames(buffer + value);
            buffer = parsed.rest;
            for (const e of parsed.events) {
              if (e.t === "end") {
                // The token ran out or access changed: a fresh token, then a
                // new state that replaces this one.
                ended = true;
                token.current = null;
                break;
              }
              setData((d) => applyEvent(d, e));
              if (e.t === "state") backoff = 1000;
            }
          }
          await reader.cancel().catch(() => {});
          if (ended) continue;
        } catch {
          if (stop.signal.aborted) return;
        }
        // Dropped: try again, a little later each time.
        await retry();
      }
    })();
    return () => stop.abort();
  }, [enabled, orgKey, fresh]);

  const summon = useCallback(
    async (agent: DockAgent, text: string) => {
      const r = await call<{
        threadId: string;
        messages: ThreadMessage[];
        refused?: { code: string; message: string };
      }>("/v1/dock/summon", {
        agent: agent.urn,
        text,
        clientId: crypto.randomUUID(),
      });
      setData((d) =>
        r.messages.reduce(
          (acc, message) =>
            applyEvent(acc, { t: "thread.message", agentUrn: agent.urn, threadId: r.threadId, message }),
          d,
        ),
      );
      if (r.refused) throw new DockError(403, r.refused.message);
    },
    [call],
  );

  const decide = useCallback(
    async (s: DockSuggestion, outcome: "accept" | "reject") => {
      const answer = await call<DecideAnswer | null>(
        `/v1/dock/suggestions/${encodeURIComponent(s.id)}`,
        { outcome },
      );
      // Accepted and waiting on an approval moves it to "waiting"; a pending
      // or unknown status leaves it as it is, never as an error.
      const decided = readDecision(answer);
      setData((d) => applyDecision(d, s, decided));
      if (decided.kind === "refused") throw new DockError(409, decided.message);
      // A receipt only for an answer that landed: accept or decline.
      iconSound(outcome === "accept" ? Checkmark : Dismiss);
    },
    [call],
  );

  const dismiss = useCallback(
    async (c: DockCard) => {
      setData((d) => applyEvent(d, { t: "card.removed", id: c.id }));
      await call(`/v1/dock/cards/${encodeURIComponent(c.id)}/dismiss`, {});
    },
    [call],
  );

  return { status: enabled ? status : ("off" as const), data, summon, decide, dismiss };
}

/** The dock sign-in, back to the page the person is on. */
function signInHref(): string {
  const here =
    typeof window === "undefined"
      ? "/dashboard"
      : `${window.location.pathname}${window.location.search}`;
  return `${DOCK_LOGIN_PATH}?next=${encodeURIComponent(here)}`;
}

/** Say once how the sign-in went (`?dock=` from the return route), then forget it. */
function useSignInOutcome() {
  const { toast } = useToast();
  useEffect(() => {
    const url = new URL(window.location.href);
    const outcome = url.searchParams.get("dock");
    if (!outcome) return;
    if (outcome === "failed") toast("Couldn't connect your specialists", { kind: "error" });
    url.searchParams.delete("dock");
    window.history.replaceState(window.history.state, "", url);
  }, [toast]);
}

export function SpecialistDock({ orgIds }: { orgIds: readonly string[] }) {
  useSignInOutcome();
  const dock = useDock(orgIds);
  return <SpecialistDockView {...dock} />;
}

/** The dock as drawn, from data alone, so the gallery and tests can hold any state. */
export function SpecialistDockView({
  status,
  data,
  summon,
  decide,
  dismiss,
}: {
  status: DockStatus;
  data: DockData;
  summon: (agent: DockAgent, text: string) => Promise<void>;
  decide: (s: DockSuggestion, outcome: "accept" | "reject") => Promise<void>;
  dismiss: (c: DockCard) => Promise<void>;
}) {
  const rows = useMemo(() => dockRows(data), [data]);
  const [open, setOpen] = useState<string | null>(null);

  if (status === "signed_out") {
    return (
      <SidebarGroup>
        <SidebarGroupContent>
          <SidebarMenu>
            <SidebarMenuItem>
              <SidebarMenuButton asChild tooltip="Connect specialists">
                <a href={signInHref()}>
                  <PlugConnected />
                  <span>Connect specialists</span>
                </a>
              </SidebarMenuButton>
            </SidebarMenuItem>
          </SidebarMenu>
        </SidebarGroupContent>
      </SidebarGroup>
    );
  }
  if (status !== "on" || rows.length === 0) return null;

  return (
    <SidebarGroup aria-label="Specialists">
      <SidebarGroupLabel>Specialists</SidebarGroupLabel>
      <SidebarGroupContent>
        <SidebarMenu>
          {rows.map((agent) => (
            <AgentRow
              key={agent.urn}
              agent={agent}
              data={data}
              expanded={open === agent.urn}
              onToggle={() => setOpen((o) => (o === agent.urn ? null : agent.urn))}
              summon={summon}
              decide={decide}
              dismiss={dismiss}
            />
          ))}
        </SidebarMenu>
      </SidebarGroupContent>
    </SidebarGroup>
  );
}

const PRESENCE_LINE: Record<DockAgent["presence"], string | null> = {
  idle: null,
  working: "Working",
  needs_you: "Waiting on you",
  paused: "Paused",
  offline: "Offline",
};

function AgentRow({
  agent,
  data,
  expanded,
  onToggle,
  summon,
  decide,
  dismiss,
}: {
  agent: DockAgent;
  data: DockData;
  expanded: boolean;
  onToggle: () => void;
  summon: (agent: DockAgent, text: string) => Promise<void>;
  decide: (s: DockSuggestion, outcome: "accept" | "reject") => Promise<void>;
  dismiss: (c: DockCard) => Promise<void>;
}) {
  const { state, isMobile, setOpen } = useSidebar();
  const working = agent.presence === "working" && agent.workingOn;
  const away = agent.presence === "paused" || agent.presence === "offline";
  const panelId = `dock-${agent.agentId}`;

  return (
    <SidebarMenuItem>
      <SidebarMenuButton
        type="button"
        size={working && !expanded ? "lg" : "default"}
        aria-expanded={expanded}
        aria-controls={expanded ? panelId : undefined}
        tooltip={agent.name}
        onClick={() => {
          // From the icon rail, open the sidebar so the panel has room.
          if (state === "collapsed" && !isMobile) {
            setOpen(true);
            if (expanded) return;
          }
          onToggle();
        }}
      >
        <span
          className={cn(
            "relative mx-1.25 flex shrink-0 group-data-[collapsible=icon]:mx-1.75",
            away && "opacity-50",
          )}
        >
          {/* 20px plus the wrapper's margins fill the 30px a nav glyph takes
              with its chip padding, so the names line up with the nav labels
              above; on the icon rail it is 16px on the nav glyphs' axis. */}
          <ActorGlyph
            name={agent.name}
            seed={agent.avatarSeed}
            size="xs"
            isAgent
            className="size-5 group-data-[collapsible=icon]:size-4"
          />
          {agent.presence === "working" && (
            <span className="absolute right-0 -bottom-0.5 flex">
              <PresenceDot online />
            </span>
          )}
        </span>
        <span className="flex min-w-0 flex-col">
          <span className="truncate">{agent.name}</span>
          {working && !expanded && (
            <span className="truncate text-xs text-muted-foreground">
              {agent.workingOn!.title}
            </span>
          )}
        </span>
      </SidebarMenuButton>
      {agent.needsYou > 0 && (
        <SidebarMenuBadge variant="coin">
          {agent.needsYou > 99 ? "99+" : agent.needsYou}
        </SidebarMenuBadge>
      )}
      {expanded && (
        <AgentPanel
          id={panelId}
          agent={agent}
          data={data}
          summon={summon}
          decide={decide}
          dismiss={dismiss}
        />
      )}
    </SidebarMenuItem>
  );
}

function AgentPanel({
  id,
  agent,
  data,
  summon,
  decide,
  dismiss,
}: {
  id: string;
  agent: DockAgent;
  data: DockData;
  summon: (agent: DockAgent, text: string) => Promise<void>;
  decide: (s: DockSuggestion, outcome: "accept" | "reject") => Promise<void>;
  dismiss: (c: DockCard) => Promise<void>;
}) {
  const { toast } = useToast();
  const cards = data.cards.filter((c) => c.agentUrn === agent.urn);
  const suggestions = data.suggestions.filter((s) => s.agentUrn === agent.urn);
  const waiting = data.waiting.filter((w) => w.suggestion.agentUrn === agent.urn);
  // The thread, oldest first, last few only: the dock is a glance, not a chat.
  const messages = data.messages
    .filter((m) => m.agentUrn === agent.urn)
    .slice(0, 4)
    .reverse();
  const line = PRESENCE_LINE[agent.presence];
  const fail = (err: unknown) =>
    toast(err instanceof Error ? err.message : UNREACHABLE, { kind: "error" });

  return (
    <div id={id} className="mt-1 mb-2 space-y-2 px-2 text-xs group-data-[collapsible=icon]:hidden">
      {line && (
        // Under the agent's name, so it reads as part of the row: the row's
        // 8px padding, the glyph's 30px and the 8px gap, less this panel's 8px.
        <p className="pl-9.5 text-muted-foreground">
          {line}
          {agent.workingOn && agent.presence === "working" && (
            <>
              {" on "}
              <a href={agent.workingOn.openUrl} className="font-medium text-foreground underline-offset-2 hover:underline">
                {agent.workingOn.title}
              </a>
            </>
          )}
        </p>
      )}

      {suggestions.map((s) => (
        <div key={s.id} className="bento-tile space-y-1.5 p-2.5">
          <p className="font-medium text-foreground">{s.title}</p>
          <p className="text-muted-foreground">{s.reason}</p>
          <div className="flex gap-1.5 pt-0.5">
            <Button size="xs" onClick={() => decide(s, "accept").catch(fail)}>
              Accept
            </Button>
            <Button size="xs" variant="ghost" onClick={() => decide(s, "reject").catch(fail)}>
              Decline
            </Button>
          </div>
        </div>
      ))}

      {waiting.map((w) => (
        <div key={w.suggestion.id} className="bento-tile space-y-1 p-2.5">
          <p className="font-medium text-foreground">{w.suggestion.title}</p>
          <p className="text-muted-foreground">
            {w.on === "product" ? "Waiting for approval in Operate" : "Waiting for approval in Admetos"}
          </p>
        </div>
      ))}

      {cards.map((c) => (
        <div key={c.id} className="bento-tile relative p-2.5 pr-8">
          <p className="font-medium text-foreground">{c.title}</p>
          <p className="mt-1 line-clamp-4 text-muted-foreground">{c.body}</p>
          {/* Positioned by a wrapper: Button's tap-target is position: relative. */}
          <span className="absolute top-1.5 right-1.5">
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={`Dismiss ${c.title}`}
              onClick={() => dismiss(c).catch(fail)}
            >
              <Dismiss />
            </Button>
          </span>
        </div>
      ))}

      {messages.length > 0 && (
        <ol className="space-y-1">
          {messages.map((m) => (
            <li
              key={m.message.id}
              className={cn(
                "w-fit max-w-[90%] rounded-2xl px-2.5 py-1.5 whitespace-pre-wrap",
                m.message.author === "person"
                  ? "ml-auto bg-primary text-primary-foreground"
                  : "bg-muted text-foreground",
              )}
            >
              {m.message.text}
            </li>
          ))}
        </ol>
      )}

      <Composer agent={agent} summon={summon} onError={fail} />
    </div>
  );
}

function Composer({
  agent,
  summon,
  onError,
}: {
  agent: DockAgent;
  summon: (agent: DockAgent, text: string) => Promise<void>;
  onError: (err: unknown) => void;
}) {
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const send = async () => {
    const body = text.trim();
    if (!body || sending) return;
    setSending(true);
    try {
      await summon(agent, body);
      iconSound(ArrowUp);
      setText("");
    } catch (err) {
      onError(err);
    } finally {
      setSending(false);
    }
  };
  return (
    <form
      className="relative"
      onSubmit={(e) => {
        e.preventDefault();
        void send();
      }}
    >
      <textarea
        rows={2}
        value={text}
        maxLength={4000}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            void send();
          }
        }}
        aria-label={`Ask ${agent.name}`}
        placeholder={`Ask ${agent.name}`}
        className="soft-field w-full resize-none p-2.5 pr-9 text-xs focus:outline-none"
      />
      <span className="absolute right-1.5 bottom-2.5 flex">
        <Button
          type="submit"
          size="icon-xs"
          aria-label={`Send to ${agent.name}`}
          disabled={sending || !text.trim()}
        >
          <ArrowUp />
        </Button>
      </span>
    </form>
  );
}
