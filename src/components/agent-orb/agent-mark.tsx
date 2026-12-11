"use client";

import { createContext, useContext } from "react";
import { AgentFace, type AgentFaceState } from "./agent-face";
import { orbSeed, type OrbState } from "./palette";

// Operate's one way to draw an agent: its face (`agent-face.tsx`, Smooth UI's
// AI Orb Face; palette.ts is copied verbatim, never edit ORB_PALETTE).
//
// Every agent graphic goes through here (ActorGlyph, the chat avatar, the
// onboarding preview), so the seed and colour rules live in one place: the
// face wears the colour a person picked for the agent (`agents.orbColor`),
// else the one its seed hashes to, and the seed is the Admetos `agt_` id when
// the agent has one, so an agent looks the same in every Admetos product, and
// Operate's own id otherwise. Colour is identity; state is the expression.
// People never get a face.

/**
 * Agents' chosen colours, by Operate id and by Admetos id, so a call site that
 * only knows the id still draws the right colour. Filled once by the dashboard
 * (`AgentColors`); empty outside it, where every face wears its seed's colour.
 */
export const AgentColorsContext = createContext<ReadonlyMap<string, string>>(
  new Map(),
);

/** How long without a heartbeat before an agent reads as offline. */
const OFFLINE_AFTER_MS = 30 * 60 * 1000;

/**
 * The orb's state from the agent's record, never from page loading:
 * paused when a person (or Admetos) paused it, working while it holds a task
 * and has been heard from recently, offline when it has not been heard from
 * in half an hour, idle otherwise.
 */
export function agentOrbState(
  agent: {
    status?: string;
    currentTaskId?: string | null;
    lastSeenAt?: number | null;
  },
  now: number = Date.now(),
): OrbState {
  if (agent.status === "paused") return "paused";
  const seen = agent.lastSeenAt ?? 0;
  if (!seen || now - seen > OFFLINE_AFTER_MS) return "offline";
  return agent.currentTaskId ? "working" : "idle";
}

export function AgentMark({
  id,
  admetosAgentId,
  px,
  state = "idle",
  label,
  color,
  className,
}: {
  /** Operate's id for the agent (or a stable stand-in, like a template slug). */
  id: string;
  admetosAgentId?: string | null;
  /** The box the mark sits in, in px. */
  px: number;
  state?: OrbState | AgentFaceState;
  /** Only when the face stands alone with no name beside it. */
  label?: string;
  /** The agent's chosen colour; looked up from `AgentColorsContext` when omitted. */
  color?: string | null;
  className?: string;
}) {
  const colors = useContext(AgentColorsContext);
  const chosen =
    color ?? colors.get(id) ?? (admetosAgentId ? colors.get(admetosAgentId) : undefined);
  return (
    <AgentFace
      seed={orbSeed({ admetosAgentId, id })}
      color={chosen}
      size={px}
      state={state}
      label={label}
      className={className}
    />
  );
}
