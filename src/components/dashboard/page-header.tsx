"use client";

import Link from "next/link";
import { Bell, Navigation } from "@/components/jiggicons";
import type { JiggiconComponent } from "jiggicons-react";
import type { ReactNode } from "react";
import { useQuery } from "convex/react";
import { api } from "@convex/_generated/api";
import { cn } from "@/lib/utils";
import { useSidebar } from "@/components/ui/sidebar";
import { UserAvatar } from "@/components/identity/user-avatar";
import { InViewHeader } from "@/components/dashboard/shell-frame";

// Every dashboard route renders this as its top element (inside the single
// SidebarProvider from dashboard/layout.tsx), so the mobile "open
// navigation" trigger lives here rather than as a floating button — it
// sticks with the header instead of permanently overlapping whatever the
// page put at its own top edge (M6).

// ── The view header ─────────────────────────────────────────────────────
//
// Adapted from yoji (Apache-2.0); see THIRD_PARTY_NOTICES.md.
//
// 52px on the window, above the card every signed-in screen lives in
// (ShellFrame portals it there). Left, the screen's name (the page's one
// <h1>) and a quiet line of context; right, the screen's controls and the
// Inbox (search stays in the nav, beside ⌘K). It never scrolls, because it
// is not in the scroll container. It replaced the floating capsule and the large headline under
// it, and the old capsule's controls all live here.
//
// What used to be the headline's sentence (`description`) is kept as one
// muted line under the header, because on several screens it is the
// record's own description (a project's, an agent's) rather than copy about
// the screen. `eyebrow` is accepted and not drawn: the nav's current row
// already says where you are.

export function PageHeader({
  icon: Icon,
  title,
  context,
  actions,
  className,
  children,
  headline = true,
  description,
  headlineActions,
}: {
  icon?: JiggiconComponent;
  title: string;
  /** Quiet inline context after the title: counts, place, timestamps. */
  context?: ReactNode;
  /** Right-aligned action cluster. */
  actions?: ReactNode;
  className?: string;
  /** A second row (tab strips, filter bars) under the header. It scrolls. */
  children?: ReactNode;
  /**
   * `false` is for full-bleed editors, which draw their own document title
   * and take no description band. A node is drawn in the header in place of
   * the title text.
   */
  headline?: boolean | ReactNode;
  /** Kept for callers; the nav says where you are, so it is not drawn. */
  eyebrow?: ReactNode;
  /** One line under the header. */
  description?: ReactNode;
  /** Actions about the title itself, drawn with the description. */
  headlineActions?: ReactNode;
}) {
  const { toggleSidebar } = useSidebar();
  const band =
    headline !== false && (description || headlineActions) ? (
      <div className="flex items-start justify-between gap-3">
        {description ? (
          <p className="min-w-0 max-w-2xl text-sm text-muted-foreground">
            {description}
          </p>
        ) : null}
        {headlineActions ? (
          <div className="flex flex-shrink-0 items-center gap-2">
            {headlineActions}
          </div>
        ) : null}
      </div>
    ) : null;

  return (
    <>
      <InViewHeader>
      <div data-view-header className={cn("ui-view-header", className)}>
        <button
          type="button"
          aria-label="Open navigation"
          onClick={toggleSidebar}
          // The only way to the nav below `md`, so it keeps a real target.
          className="tap-target -ml-1.5 flex size-8 flex-shrink-0 items-center justify-center rounded-full text-foreground hover:bg-muted md:hidden"
        >
          <Navigation className="size-4" aria-hidden />
        </button>
        {Icon && (
          <Icon
            animate="none"
            aria-hidden
            className="size-4 flex-shrink-0 text-muted-foreground"
          />
        )}
        <h1 className="min-w-0 truncate text-sm font-semibold tracking-tight">
          {typeof headline === "boolean" ? title : headline}
        </h1>
        {context && (
          <div className="hidden min-w-0 items-center gap-2 truncate text-sm text-muted-foreground sm:flex">
            {context}
          </div>
        )}
        <div className="ml-auto flex min-w-0 flex-shrink-0 items-center gap-1.5">
          {actions}
          <InboxBell />
        </div>
      </div>
      </InViewHeader>
      {children && (
        <div className="ui-view-band -mx-4 -mt-6 mb-6 sm:-mx-6">{children}</div>
      )}
      {band}
    </>
  );
}

/**
 * The Inbox, from any screen: a bell with the number waiting on you.
 *
 * A count, never a dot: a dot says "something" and makes you go and look,
 * the number says how much.
 */
export function InboxBell() {
  const unreadMentions = useQuery(api.mentions.unreadCountForCurrent, {});
  const unreadUpdates = useQuery(api.notificationCenter.unreadCount, {});
  // Obligations count too. A badge that showed only mentions taught people
  // that a quiet Inbox meant nothing was waiting — while four kinds of
  // "your turn" sat behind it unread.
  const waitingOnYou = useQuery(api.obligations.countForCurrentUser, {});
  const unread =
    (unreadMentions ?? 0) + (unreadUpdates ?? 0) + (waitingOnYou ?? 0);
  return (
    <Link
      href="/dashboard/inbox"
      aria-label={unread > 0 ? `Inbox, ${unread} unread` : "Inbox"}
      className="tap-target relative flex h-8 min-w-8 items-center justify-center gap-1.5 rounded-full px-2 text-foreground transition-colors hover:bg-muted"
    >
      <Bell aria-hidden className="size-4" />
      {unread > 0 && (
        <span
          aria-hidden
          className="ui-figure text-xs font-medium text-muted-foreground"
        >
          {unread > 99 ? "99+" : unread}
        </span>
      )}
    </Link>
  );
}

/**
 * The capsule's right end: notifications, then you.
 *
 * The reference's welcome bar closes with exactly this — a circular bell and
 * the avatar — and it is what makes the capsule the product's chrome rather
 * than a titled div: whichever page you are on, the same two things hold the
 * right edge. One header is mounted at a time, so the unread subscriptions
 * here cost what the sidebar's badge already costs, not a multiple of it.
 *
 * Exported so Chat's top chrome (`chat/shell/top-chrome.tsx`) can mount the
 * same cluster at the same end of its own capsule — one chrome, both modes,
 * rather than a lookalike bell that can drift from this one.
 */
export function CapsuleCluster() {
  const me = useQuery(api.users.current, {});
  return (
    <div className="flex items-center gap-1.5 pl-1">
      <InboxBell />
      {/* A name can lag the row (webhook sync), and a cluster missing its
          avatar reads as broken chrome — fall back rather than vanish. */}
      {me ? (
        <UserAvatar
          name={me.name || "You"}
          seed={me.clerkId}
          imageUrl={me.imageUrl}
          size="md"
        />
      ) : null}
    </div>
  );
}
