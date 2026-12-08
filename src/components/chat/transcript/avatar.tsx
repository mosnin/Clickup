"use client";

// The identity mark: a face, or the generated preset standing in for one.
//
// Local rather than reaching for the dashboard's `ActorGlyph` — that component
// belongs to the concurrent dynamic-UI build and is off limits — and local
// rather than `ui/avatar.tsx` because this one has a job that primitive does
// not: it says whether the principal is an agent, at 24px. An agent is the
// Admetos agent orb (`agent-orb/agent-mark.tsx`), a person their photo or the
// generated preset below.
//
// Nobody without a photo gets a letter. The stand-in is the shared generated
// preset (`identity/user-avatar`'s source, a hash-seeded pixel field), which
// is deterministic from the pubkey — so the same person is the same picture in
// every room without storing a preference, and a room of strangers is legible
// before anybody has uploaded anything. The tint stays as the ground the
// canvas paints over, so a mark is never a transparent hole mid-mount.

import AgentAvatar from "@/components/smoothui/agent-avatar";
import { AgentMark } from "@/components/agent-orb/agent-mark";
import type { OrbState } from "@/components/agent-orb/palette";
import { cn } from "@/lib/utils";

/** Six pastel fills from the brand's own set. Meaning is carried elsewhere. */
const TINTS = [
  "var(--color-pastel-blue, #dbeafe)",
  "var(--color-pastel-green, #dcfce7)",
  "var(--color-pastel-amber, #fef3c7)",
  "var(--color-pastel-pink, #fce7f3)",
  "var(--color-pastel-purple, #ede9fe)",
  "var(--color-pastel-teal, #ccfbf1)",
];

function tintFor(seed: string): string {
  let hash = 0;
  for (let i = 0; i < seed.length; i += 1) hash = (hash * 31 + seed.charCodeAt(i)) | 0;
  return TINTS[Math.abs(hash) % TINTS.length];
}

export function ActorAvatar({
  label,
  pubkey,
  avatarUrl,
  isAgent,
  agentId,
  orbState,
  size = 36,
  className,
}: {
  label: string;
  pubkey: string;
  avatarUrl?: string;
  isAgent?: boolean;
  /**
   * An agent's Operate id, or its Admetos `agt_` id when it has one, so the
   * orb matches the one on every other screen. Chat names principals by
   * signing key, so a caller that only has the key falls back to it.
   */
  agentId?: string;
  orbState?: OrbState;
  size?: number;
  className?: string;
}) {
  // An agent is drawn as the Admetos agent orb, never the generated pixel
  // sprite people get: one face per agent across every Admetos product.
  if (isAgent) {
    return (
      <span
        title={label}
        aria-hidden
        data-agent="true"
        style={{ width: size, height: size }}
        className={cn("inline-flex shrink-0 items-center justify-center", className)}
      >
        <AgentMark id={agentId || pubkey || label} px={size} state={orbState} />
      </span>
    );
  }
  return (
    <span
      // `title` and not an aria-label: the name is already in the row's header
      // beside it, and a second announcement of the same word is noise to a
      // screen reader rather than help.
      title={label}
      aria-hidden
      data-agent="false"
      style={{
        width: size,
        height: size,
        borderRadius: "9999px",
        background: avatarUrl ? undefined : tintFor(pubkey || label),
        // Kept for the mount gap and for a browser with no 2D context: the
        // pastel ground with dark ink on it is the brand's chip rule, and it
        // is what shows for the frame before the canvas paints itself over.
        color: avatarUrl ? undefined : "rgb(16 16 16 / 0.72)",
      }}
      className={cn(
        "inline-flex shrink-0 select-none items-center justify-center overflow-hidden font-semibold",
        className,
      )}
    >
      {avatarUrl ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={avatarUrl} alt="" className="size-full object-cover" />
      ) : (
        <AgentAvatar
          seed={pubkey || label}
          size={size}
          animated={false}
          aria-hidden
          role={undefined}
          aria-label={undefined}
        />
      )}
    </span>
  );
}
