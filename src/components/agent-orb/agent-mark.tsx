"use client";

import { AgentOrb } from "./AgentOrb";
import { ORB_SIZES, orbSeed, type OrbSize, type OrbState } from "./palette";

// Operate's one way to draw an agent: the Admetos agent orb (the kit files
// beside this one are copied verbatim; never edit ORB_PALETTE).
//
// Every agent graphic goes through here (ActorGlyph, the chat avatar, the
// onboarding preview), so the seed rule and the size rounding live in one
// place: the orb is seeded by the Admetos `agt_` id when the agent has one,
// so an agent looks the same in every Admetos product, and by Operate's own
// id otherwise. People never get an orb.

/** The largest kit size that fits the box, so an orb never outgrows its slot. */
export function orbSizeFor(px: number): OrbSize {
  let pick: OrbSize = ORB_SIZES[0];
  for (const size of ORB_SIZES) if (size <= px) pick = size;
  return pick;
}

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
  idleBlink,
  className,
}: {
  /** Operate's id for the agent (or a stable stand-in, like a template slug). */
  id: string;
  admetosAgentId?: string | null;
  /** The box the mark sits in, in px; rounded down to a kit size. */
  px: number;
  state?: OrbState;
  /** Only when the orb stands alone with no name beside it. */
  label?: string;
  idleBlink?: boolean;
  className?: string;
}) {
  return (
    <AgentOrb
      seed={orbSeed({ admetosAgentId, id })}
      size={orbSizeFor(px)}
      state={state}
      label={label}
      idleBlink={idleBlink}
      className={className}
    />
  );
}
