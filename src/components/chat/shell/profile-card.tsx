"use client";

// The footer card: who you are, and where you are.
//
// Buzz stacks your display name over your *status*, and cross-fades that line
// to the community name on hover. We have no status concept yet, so the
// cross-fade would be an animation between a line and itself — the second line
// is simply the community, which is the half of the pair that actually tells
// you something a room can be wrong about.
//
// The avatar is the login provider's own account menu (AccountButton), not a
// picture of one. It is the account menu — manage account, sign out — and
// reproducing that surface here would mean a second, worse copy of something
// that already works.

import { AccountButton } from "@/lib/identity";
import { useCustomize } from "@/components/appearance/customize-provider";
import { MorphGlyph } from "@/components/morph-glyph";
import { GLYPH } from "@/lib/glyphs";
import { useChatShell } from "./chat-shell";

/**
 * The way into customise mode, worded and shaped exactly as the Work
 * sidebar words and shapes it.
 *
 * Same verb, same icon, same "Done customising" on the way out — because it
 * is the same act on the same product, and a reader who learned it in one
 * half should not have to discover it again in the other. It lives beside
 * the theme control and the account row for the same reason it does in Work:
 * these are the three things about the application rather than about the
 * work, and they belong together at the bottom.
 */
export function ChatCustomiseRow() {
  const { active, setActive } = useCustomize();
  const { closeNav } = useChatShell();
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={() => {
        const next = !active;
        setActive(next);
        // Below md the sidebar is a drawer covering the whole screen, so
        // entering the mode from inside it would hide the one surface the
        // mode exists to let you edit. Only on entry — closing the nav
        // under somebody who is still using it is its own small rudeness.
        if (next) closeNav();
      }}
      className="chat-row justify-start px-2 hover:bg-[var(--chat-hover)] aria-pressed:bg-[var(--chat-active)]"
    >
      {/* The glyph is the state. Sparkles means "you could shape this",
          a tick means "you are done shaping it" — the same object having
          changed, which is the only thing worth morphing. */}
      <MorphGlyph
        icon={active ? GLYPH.check : GLYPH.sparkles}
        size={14}
        className="chat-quiet shrink-0"
      />
      <span className="flex-1 truncate text-left">
        {active ? "Done customizing" : "Customize"}
      </span>
    </button>
  );
}

export function ChatProfileCard() {
  return (
    // One line reading "Account", exactly as the Work sidebar's footer does.
    //
    // This used to stack your display name over the community name. Both
    // halves became redundant the moment the community switcher moved to the
    // top of the sidebar: the community is now named in the header, and your
    // own name is one click away in the avatar's own menu. Saying the
    // community twice on one screen is what makes a layout feel unconsidered,
    // and the second copy was the one carrying no new information.
    <div className="flex min-w-0 flex-1 items-center gap-2 rounded-xl px-1 py-1">
      <AccountButton />
      <span className="chat-quiet min-w-0 flex-1 truncate text-xs">Account</span>
    </div>
  );
}
