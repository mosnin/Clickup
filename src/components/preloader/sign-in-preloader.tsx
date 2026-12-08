"use client";

import { useQuery } from "convex/react";
import { api } from "@convex/_generated/api";
import { PostSignInPreloader } from "./PostSignInPreloader";

// The once-per-sign-in overlay (the kit's PostSignInPreloader): Operate's
// mark with the brand's four signal colours moving through it, then
// "by Admetos" below it, then the dashboard. `play` comes from the one-shot
// cookie the sign-in callback sets (read by the dashboard layout); the
// overlay clears it on mount, so a refresh never replays it. It holds on the
// stack until the sidebar tree, the shell's first query, has loaded.
export function SignInPreloader({ play }: { play: boolean }) {
  const tree = useQuery(api.sidebar.tree, play ? {} : "skip");
  return (
    <PostSignInPreloader
      play={play}
      ready={!play || tree !== undefined}
      logoSrc="/brand/operate-icon-dark.svg"
      admetosMarkSrc="/admetos-mark-96.png"
      productName="Operate"
      colors={[
        "var(--color-signal-lime)",
        "var(--color-signal-yellow)",
        "var(--color-signal-pink)",
        "var(--color-signal-teal)",
      ]}
    />
  );
}
