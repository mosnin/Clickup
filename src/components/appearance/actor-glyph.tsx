"use client";

import { useAppearance } from "@/components/appearance/appearance-provider";
import { Monogram } from "@/components/dashboard/monogram";
import { Orb } from "@/components/dashboard/orb";
import { AgentMark } from "@/components/agent-orb/agent-mark";
import type { OrbState } from "@/components/agent-orb/palette";
import { identityFill } from "@/lib/identity-color";
import { cn } from "@/lib/utils";

// How a teammate is pictured.
//
// The app already had two answers to this and no way to choose between them:
// `Orb` (a living gradient) and `Monogram` (an initial in a filled circle).
// Which one is right is a taste question about a mark that appears hundreds of
// times on a busy screen — a room full of glowing orbs is delightful at eight
// agents and noisy at eighty — so it belongs to the space, with a personal
// override, like the rest of the room's visual language.
//
// Four answers rather than two, because the interesting ones are at the ends:
// `dot` is a coloured pip and nothing else, for people who want the names to
// carry the screen, and `glyph` marks agents as machines rather than as people
// with initials, which some teams want to be able to see at a glance.
//
// Agents are the exception now: an agent is always its face (Smooth UI's AI
// Orb Face, `agent-orb/agent-mark.tsx`), so the style reaches people only.
// `face`, the default, pairs agents' faces with people's initials: the eyes
// say "agent" and the letter says "person". `glyph` draws a person the way
// `monogram` does.

const DOT_SIZE = { xs: "h-2 w-2", sm: "h-2.5 w-2.5", md: "h-3 w-3", lg: "h-3.5 w-3.5" };
const BOX_SIZE = { xs: "h-6 w-6", sm: "h-8 w-8", md: "h-10 w-10", lg: "h-12 w-12" };
/** Orb and Monogram size their own boxes; these map our scale onto theirs. */
const MONOGRAM_SIZE = { xs: "sm", sm: "sm", md: "md", lg: "lg" } as const;
/** The same boxes in px, for the agent's face. */
const BOX_PX = { xs: 24, sm: 32, md: 40, lg: 48 };

export type GlyphSize = "xs" | "sm" | "md" | "lg";

export function ActorGlyph({
  name,
  seed,
  size = "sm",
  /** Agents can be marked as machines; people never are. */
  isAgent = false,
  admetosAgentId,
  state,
  className,
}: {
  name: string;
  seed?: string;
  size?: GlyphSize;
  isAgent?: boolean;
  /** An agent's Admetos id, so it is the same orb in every Admetos product. */
  admetosAgentId?: string | null;
  /** An agent's state from its record (see `agentOrbState`). */
  state?: OrbState;
  className?: string;
}) {
  const { appearance } = useAppearance();
  const style = appearance.agentIcon;
  const key = seed ?? name;

  // An agent is always its face, whatever the teammate style: the face is the
  // agent in every Admetos product, so a room's style choice reaches people
  // and never repaints an agent into a letter or a pip.
  if (isAgent) {
    return (
      <AgentMark
        id={key}
        admetosAgentId={admetosAgentId}
        px={BOX_PX[size]}
        state={state}
        className={className}
      />
    );
  }

  if (style === "dot") {
    return (
      <span
        aria-hidden
        title={name}
        style={identityFill(key)}
        className={cn("inline-block flex-shrink-0 rounded-full", DOT_SIZE[size], className)}
      />
    );
  }

  if (style === "face" || style === "monogram" || style === "glyph") {
    return (
      <Monogram
        name={name}
        seed={seed}
        size={MONOGRAM_SIZE[size]}
        className={cn(BOX_SIZE[size], className)}
      />
    );
  }

  return <Orb seed={key} size={size} label={name} className={className} />;
}
