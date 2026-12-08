"use client";

import {
  createContext,
  useContext,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { SidebarInset } from "@/components/ui/sidebar";
import { SHELL_CARD, SHELL_INSET, SHELL_PAGE } from "@/lib/shell";

// Adapted from yoji (Apache-2.0); see THIRD_PARTY_NOTICES.md.
//
// The work half of the shell: the view header on the window, the one card
// under it. The header is drawn by the page (PageHeader knows the screen's
// name and controls) but lives up here, outside the card, so it never
// scrolls and the card holds only the work. Pages reach the slot through
// context and render into it with a portal.

/**
 * `undefined`: no frame above this page (a gallery harness, an embed), so a
 * header draws in place. `null`: the frame exists and its slot has not
 * mounted yet. An element: draw the header there.
 */
const ViewHeaderSlot = createContext<HTMLElement | null | undefined>(
  undefined,
);

export function ShellFrame({
  children,
  ...props
}: ComponentProps<typeof SidebarInset>) {
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  return (
    <SidebarInset {...props} className={SHELL_INSET}>
      <div ref={setSlot} className="ui-header-slot" />
      {/* The scroll container. `data-squircle` brings its CSS-only corner
          into the squircle engine (src/lib/squircles.ts). */}
      <div className={SHELL_CARD} data-squircle data-shell-card>
        <div className={SHELL_PAGE}>
          <ViewHeaderSlot.Provider value={slot}>{children}</ViewHeaderSlot.Provider>
        </div>
      </div>
    </SidebarInset>
  );
}

/** Draws its children in the window's header slot when there is one. */
export function InViewHeader({ children }: { children: ReactNode }) {
  const slot = useContext(ViewHeaderSlot);
  if (slot === undefined) return <>{children}</>;
  if (slot === null) return null;
  return createPortal(children, slot);
}
