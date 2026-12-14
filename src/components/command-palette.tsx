"use client";

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery } from "convex/react";
import { useIdentity } from "@/lib/identity";
import { Add, ArrowEnter, Bot, ChatMultiple, CheckboxChecked, Desktop, DocumentText, Grid, Home, LayoutMasonry, List, MailInbox, NumberSymbol, People, Search, Speaker, WeatherMoon, WeatherSunny } from "@/components/jiggicons";
import { api } from "@convex/_generated/api";
import type { Id } from "@convex/_generated/dataModel";
import { cn } from "@/lib/utils";
import { parseQuickAdd } from "@/lib/quick-add";
import { setTheme } from "@/components/theme-toggle";
import { useAppearance } from "@/components/appearance/appearance-provider";
import { useToast } from "@/components/toast";
import { AnimatePresence, EASE, motion } from "@/components/motion";
import { SPRING_LAYOUT } from "@/lib/motion-tokens";
import { errorMessage } from "@/lib/errors";
import { capCommandPaletteItems } from "@/lib/command-palette-items";
import { userSpacesFromTree } from "@/lib/user-spaces";
// C12 — one search. Chat's messages, plus the tasks and pages its unified
// search reaches, folded into the same list. A hook rather than a query here so
// this file stays a Work-side file with a three-line diff.
import { useChatPaletteHits } from "@/components/chat/bridge";

// ⌘K command palette: jump to any list/doc/board/workspace/agent, search
// tasks by title, or create a task without leaving the keyboard. Mounted
// once in the dashboard layout; other components can open it by
// dispatching the "open-command-palette" window event.

type Item = {
  key: string;
  group: string;
  label: string;
  hint?: string;
  icon?: React.ComponentType<{ className?: string }>;
  run: () => void | Promise<void>;
};

export function CommandPalette() {
  const router = useRouter();
  const { toast } = useToast();
  const { appearance, commit: commitAppearance } = useAppearance();
  const soundsOn = appearance.sounds === "on";
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [highlight, setHighlight] = useState(0);
  // null = normal mode; a string = "new task" mode with that title,
  // where the input now filters lists to create the task in.
  const [createTitle, setCreateTitle] = useState<string | null>(null);
  // "New page/whiteboard/list" flows: pick a space, then (lists only) a name.
  const [spacePick, setSpacePick] = useState<"page" | "board" | "list" | null>(
    null,
  );
  const [listNameSpace, setListNameSpace] = useState<Id<"spaces"> | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

  const tree = useQuery(api.sidebar.tree, open ? {} : "skip");
  const agents = useQuery(api.agents.listForCurrentUser, open ? {} : "skip");
  const taskHits = useQuery(
    api.tasks.quickSearch,
    open && createTitle === null && query.trim().length >= 2
      ? { text: query }
      : "skip",
  );
  const chat = useChatPaletteHits(query, open && createTitle === null);
  const createTask = useMutation(api.tasks.create);
  const createPage = useMutation(api.pages.create);
  const { user } = useIdentity();
  const currentUserId = user?.id ?? null;
  const createWhiteboard = useMutation(api.whiteboards.create);
  const createList = useMutation(api.lists.create);

  const close = useCallback(() => {
    setOpen(false);
    setQuery("");
    setCreateTitle(null);
    setSpacePick(null);
    setListNameSpace(null);
  }, []);

  // Global shortcuts: ⌘K / Ctrl+K toggles; "open-command-palette" event
  // (sidebar search button) opens.
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setOpen((v) => !v);
        setQuery("");
        setCreateTitle(null);
      }
    }
    function onOpenEvent() {
      setOpen(true);
      setQuery("");
      setCreateTitle(null);
    }
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("open-command-palette", onOpenEvent);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("open-command-palette", onOpenEvent);
    };
  }, []);

  useEffect(() => {
    if (open) requestAnimationFrame(() => inputRef.current?.focus());
  }, [open]);
  // Any change to what the palette is showing starts the highlight at the top.
  const showing = { query, open, createTitle, spacePick, listNameSpace };
  const [shown, setShown] = useState(showing);
  if (
    showing.query !== shown.query ||
    showing.open !== shown.open ||
    showing.createTitle !== shown.createTitle ||
    showing.spacePick !== shown.spacePick ||
    showing.listNameSpace !== shown.listNameSpace
  ) {
    setShown(showing);
    setHighlight(0);
  }

  // Every list in the tree, used both for navigation and for the
  // create-task list picker.
  const allLists = useMemo(() => {
    if (!tree) return [];
    const out: { id: Id<"lists">; name: string; place: string }[] = [];
    const spaces = [
      ...userSpacesFromTree(tree).map((space) => ({
        space,
        place: "Personal",
      })),
      ...tree.workspaces.flatMap((w) =>
        w.spaces.map((s) => ({ space: s, place: w.name })),
      ),
    ];
    for (const { space, place } of spaces) {
      for (const l of space.lists) {
        out.push({ id: l._id, name: l.name, place: `${place} · ${space.name}` });
      }
      for (const f of space.projects) {
        for (const l of f.lists) {
          out.push({
            id: l._id,
            name: l.name,
            place: `${place} · ${f.name}`,
          });
        }
      }
    }
    return out;
  }, [tree]);

  const allSpaces = useMemo(() => {
    if (!tree) return [];
    // The scope travels with the space: a page lives in a scope (a person or
    // a workspace) and shows up wherever it is attached, so creating one from
    // a space needs both.
    const out: {
      id: Id<"spaces">;
      name: string;
      place: string;
      scopeType: "user" | "workspace";
      scopeId: string;
    }[] = [];
    if (currentUserId) {
      for (const space of userSpacesFromTree(tree)) {
        out.push({
          id: space._id,
          name: space.name,
          place: "Personal",
          scopeType: "user",
          scopeId: currentUserId,
        });
      }
    }
    for (const w of tree.workspaces)
      for (const sp of w.spaces)
        out.push({
          id: sp._id,
          name: sp.name,
          place: w.name,
          scopeType: "workspace",
          scopeId: w._id,
        });
    return out;
  }, [tree, currentUserId]);

  const items = useMemo<Item[]>(() => {
    const q = query.trim().toLowerCase();
    const nav = (href: string) => () => {
      router.push(href);
      close();
    };

    // ── Create mode: the list picker. The title runs through the
    //    quick-add grammar ("tomorrow", "!high") so dates and priority
    //    typed in the title become real fields. ──
    if (createTitle !== null) {
      const parsed = parseQuickAdd(createTitle);
      const extras = parsed.matched.map((m) => m.label).join(" · ");
      const group = `New task: “${parsed.title || createTitle}”${extras ? ` · ${extras}` : ""}`;
      return allLists
        .filter((l) => !q || l.name.toLowerCase().includes(q))
        .slice(0, 8)
        .map((l) => ({
          key: `create-${l.id}`,
          group,
          label: l.name,
          hint: l.place,
          icon: List,
          run: async () => {
            try {
              const taskId = await createTask({
                listId: l.id,
                title: parsed.title || createTitle,
                dueDate: parsed.dueDate,
                priority: parsed.priority,
              });
              close();
              toast(`Task created in ${l.name}`);
              router.push(`/dashboard/l/${l.id}/t/${taskId}`);
            } catch (e) {
              toast(errorMessage(e, "Couldn't create task"), {
                kind: "error",
              });
            }
          },
        }));
    }

    // ── Space picker for New page / whiteboard / list ──
    if (spacePick !== null) {
      const label =
        spacePick === "page"
          ? "New page in…"
          : spacePick === "board"
            ? "New whiteboard in…"
            : "New list in…";
      return allSpaces
        .filter((sp) => !q || sp.name.toLowerCase().includes(q))
        .slice(0, 8)
        .map((sp) => ({
          key: `space-${sp.id}`,
          group: label,
          label: sp.name,
          hint: sp.place,
          icon: Home,
          run: async () => {
            if (spacePick === "page") {
              try {
                // Created *and attached* in one step: starting from a space
                // means the page belongs to that space, so there is no
                // second decision to get wrong.
                const pageId = await createPage({
                  scopeType: sp.scopeType,
                  scopeId: sp.scopeId,
                  title: "Untitled",
                  attachTo: { targetType: "space", targetId: sp.id },
                });
                close();
                router.push(`/dashboard/pages/${pageId}`);
              } catch (e) {
                toast(errorMessage(e, "Couldn't create the page"), {
                  kind: "error",
                });
              }
            } else if (spacePick === "board") {
              try {
                const wbId = await createWhiteboard({
                  parentType: "space",
                  parentId: sp.id,
                  title: "Untitled board",
                });
                close();
                router.push(`/dashboard/wb/${wbId}`);
              } catch (e) {
                toast(errorMessage(e, "Couldn't create whiteboard"), {
                  kind: "error",
                });
              }
            } else {
              setSpacePick(null);
              setListNameSpace(sp.id);
              setQuery("");
            }
          },
        }));
    }

    // ── List-name step: no items; Enter creates. ──
    if (listNameSpace !== null) return [];

    // ── Normal mode ──
    const out: Item[] = [];
    const match = (label: string) => !q || label.toLowerCase().includes(q);

    const statics: Item[] = [
      { key: "home", group: "Go to", label: "Home", icon: Home, run: nav("/dashboard") },
      { key: "my-work", group: "Go to", label: "My work", icon: CheckboxChecked, run: nav("/dashboard/my-work") },
      { key: "inbox", group: "Go to", label: "Inbox", icon: MailInbox, run: nav("/dashboard/inbox") },
      { key: "personal", group: "Go to", label: "Personal space", icon: Home, run: nav(tree?.personal ? `/dashboard/s/${tree.personal._id}` : "/dashboard/personal") },
      { key: "agents", group: "Go to", label: "Agents", icon: Bot, run: nav("/dashboard/agents") },
      { key: "templates", group: "Go to", label: "Templates", icon: LayoutMasonry, run: nav("/dashboard/templates") },
    ];
    out.push(...statics.filter((s) => match(s.label)));

    for (const w of tree?.workspaces ?? []) {
      if (!match(w.name)) continue;
      out.push({
        key: `ws-${w._id}`,
        group: "Workspaces",
        label: w.name,
        icon: People,
        run: nav(`/dashboard/w/${w._id}`),
      });
    }

    for (const l of allLists) {
      if (!match(l.name)) continue;
      out.push({
        key: `list-${l.id}`,
        group: "Lists",
        label: l.name,
        hint: l.place,
        icon: List,
        run: nav(`/dashboard/l/${l.id}`),
      });
    }

    const spaces = [
      ...(tree ? userSpacesFromTree(tree) : []),
      ...(tree?.workspaces.flatMap((w) => w.spaces) ?? []),
    ];
    for (const s of spaces) {
      for (const d of s.pages) {
        if (!match(d.title)) continue;
        out.push({
          key: `page-${d._id}`,
          group: "Pages",
          label: d.title,
          hint: s.name,
          icon: DocumentText,
          run: nav(`/dashboard/pages/${d._id}`),
        });
      }
      for (const wb of s.whiteboards) {
        if (!match(wb.title)) continue;
        out.push({
          key: `wb-${wb._id}`,
          group: "Whiteboards",
          label: wb.title,
          hint: s.name,
          icon: Grid,
          run: nav(`/dashboard/wb/${wb._id}`),
        });
      }
    }

    const allAgents = agents
      ? [...agents.personal, ...agents.workspaces.flatMap((w) => w.agents)]
      : [];
    for (const a of allAgents) {
      if (!match(a.name)) continue;
      out.push({
        key: `agent-${a._id}`,
        group: "Agents",
        label: a.name,
        icon: Bot,
        run: nav(`/dashboard/agents/${a._id}`),
      });
    }

    const seenTasks = new Set<string>();
    for (const t of taskHits ?? []) {
      seenTasks.add(t.taskId);
      out.push({
        key: `task-${t.taskId}`,
        group: "Tasks",
        label: t.title,
        hint: t.listName,
        icon: CheckboxChecked,
        run: nav(`/dashboard/l/${t.listId}/t/${t.taskId}`),
      });
    }

    // Chat's half of the answer. A task can come back from both searches, so
    // the ones already listed are skipped rather than shown twice — one row per
    // thing is the whole reason the palette is readable.
    //
    // One entry per kind the unified hit declares, rather than "message or
    // else": a palette glyph is a semantic type indicator, so drawing a page
    // and a room as checkboxes says both are tasks. Rooms are their own group
    // because they are the one hit you navigate *to* rather than read.
    const CHAT_HIT = {
      message: { group: "Messages", icon: ChatMultiple },
      room: { group: "Rooms", icon: NumberSymbol },
      task: { group: "Chat", icon: CheckboxChecked },
      page: { group: "Chat", icon: DocumentText },
    } as const;
    for (const hit of chat.hits) {
      if (hit.kind === "task" && seenTasks.has(hit.id)) continue;
      const shape = CHAT_HIT[hit.kind];
      out.push({
        key: `chat-${hit.kind}-${hit.id}`,
        group: shape.group,
        label: hit.label,
        hint: hit.context,
        icon: shape.icon,
        run: nav(hit.href),
      });
    }

    // Creation + theme actions, reachable by name.
    const actionItems: Item[] = [
      {
        key: "search-everything",
        group: "Actions",
        label: q ? `Search everything for “${query.trim()}”` : "Search everything…",
        icon: Search,
        run: () => {
          const target = query.trim()
            ? `/dashboard/search?q=${encodeURIComponent(query.trim())}`
            : "/dashboard/search";
          router.push(target);
          close();
        },
      },
      {
        key: "new-page",
        group: "Actions",
        label: "New page…",
        icon: DocumentText,
        run: () => {
          setSpacePick("page");
          setQuery("");
        },
      },
      {
        key: "new-wb",
        group: "Actions",
        label: "New whiteboard…",
        icon: Grid,
        run: () => {
          setSpacePick("board");
          setQuery("");
        },
      },
      {
        key: "new-list",
        group: "Actions",
        label: "New list…",
        icon: List,
        run: () => {
          setSpacePick("list");
          setQuery("");
        },
      },
      // Sprints are workspace-scoped: one action per workspace, landing on
      // its Sprints tab with the create form already open.
      ...(tree?.workspaces ?? []).map((w) => ({
        key: `new-sprint-${w._id}`,
        group: "Actions",
        label:
          (tree?.workspaces.length ?? 0) > 1
            ? `New sprint in ${w.name}…`
            : "New sprint…",
        icon: Add,
        run: () => {
          router.push(`/dashboard/w/${w._id}?tab=sprints&new=1`);
          close();
        },
      })),
      {
        key: "toggle-sounds",
        group: "Actions",
        // The same setting as the appearance studio's Sounds switch (a
        // personal key, so it follows the person to every device). The label
        // states the action, not the state.
        label: soundsOn
          ? "Sounds: turn interface sounds off"
          : "Sounds: turn interface sounds on",
        icon: Speaker,
        run: () => {
          commitAppearance({ sounds: soundsOn ? "off" : "on" }, "personal");
          close();
        },
      },
      {
        key: "theme-light",
        group: "Actions",
        label: "Theme: light",
        icon: WeatherSunny,
        run: () => {
          setTheme("light");
          close();
        },
      },
      {
        key: "theme-dark",
        group: "Actions",
        label: "Theme: dark",
        icon: WeatherMoon,
        run: () => {
          setTheme("dark");
          close();
        },
      },
      {
        key: "theme-system",
        group: "Actions",
        label: "Theme: follow system",
        icon: Desktop,
        run: () => {
          setTheme("system");
          close();
        },
      },
    ];
    out.push(
      ...actionItems.filter(
        (a) => a.key === "search-everything" ? true : match(a.label),
      ),
    );

    // Quick-create is always reachable; with text typed it carries the text
    // through as the task title. When nothing strongly matches what was
    // typed, creating IS the primary intent, so it goes first and plain
    // Enter creates. (⌘Enter always creates, regardless of highlight.)
    const createItem: Item = {
      key: "new-task",
      group: "Actions",
      label: q ? `New task “${query.trim()}”` : "New task…",
      hint: q ? "⌘↵" : undefined,
      icon: Add,
      run: () => {
        setCreateTitle(query.trim() || "");
        setQuery("");
      },
    };
    const strongMatch =
      !q ||
      out.some(
        (item) =>
          item.key !== "search-everything" &&
          item.label.toLowerCase().startsWith(q),
      );
    if (strongMatch) out.push(createItem);
    else out.unshift(createItem);

    return capCommandPaletteItems(out);
  }, [
    query,
    createTitle,
    spacePick,
    listNameSpace,
    tree,
    agents,
    taskHits,
    chat.hits,
    allLists,
    allSpaces,
    router,
    close,
    createTask,
    createPage,
    createWhiteboard,
    toast,
    soundsOn,
    commitAppearance,
  ]);

  function onInputKeyDown(e: React.KeyboardEvent) {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setHighlight((h) => Math.min(h + 1, items.length - 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setHighlight((h) => Math.max(h - 1, 0));
    } else if (e.key === "Enter") {
      e.preventDefault();
      // Naming a new list: Enter creates it in the picked space.
      if (listNameSpace !== null) {
        const name = query.trim();
        if (!name) return;
        void (async () => {
          try {
            const listId = await createList({
              name,
              parentType: "space",
              parentId: listNameSpace,
            });
            close();
            router.push(`/dashboard/l/${listId}`);
          } catch (e) {
            toast(errorMessage(e, "Couldn't create list"), {
              kind: "error",
            });
          }
        })();
        return;
      }
      // ⌘Enter / Ctrl+Enter: create a task from the typed text, always.
      if (
        (e.metaKey || e.ctrlKey) &&
        createTitle === null &&
        spacePick === null
      ) {
        setCreateTitle(query.trim() || "");
        setQuery("");
        return;
      }
      // In create mode with no title yet, Enter locks in the title.
      if (createTitle === "" && query.trim()) {
        setCreateTitle(query.trim());
        setQuery("");
        return;
      }
      items[highlight]?.run();
    } else if (e.key === "Escape") {
      e.preventDefault();
      if (listNameSpace !== null) {
        setListNameSpace(null);
        setSpacePick("list");
        setQuery("");
      } else if (spacePick !== null) {
        setSpacePick(null);
        setQuery("");
      } else if (createTitle !== null) {
        setCreateTitle(null);
        setQuery("");
      } else {
        close();
      }
    }
  }

  // Keep the highlighted row in view while arrowing.
  useEffect(() => {
    listRef.current
      ?.querySelector('[data-highlighted="true"]')
      ?.scrollIntoView({ block: "nearest" });
  }, [highlight]);

  const awaitingTitle = createTitle === "";

  return (
    <AnimatePresence>
      {/* Chat's subscriptions render nothing and sit outside the palette's own
          presence animation, so opening and closing does not tear them down
          mid-query. */}
      {chat.subscriptions}
      {open && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.15 }}
          className="fixed inset-0 z-[65] bg-black/30 backdrop-blur-sm"
          onPointerDown={(e) => {
            if (e.target === e.currentTarget) close();
          }}
        >
          <motion.div
            initial={{ opacity: 0, y: 12, scale: 0.98 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 8, scale: 0.98 }}
            transition={{ duration: 0.25, ease: EASE }}
            className="mx-auto mt-[12vh] w-[min(560px,calc(100vw-2rem))] overflow-hidden rounded-2xl border border-border bg-popover text-popover-foreground shadow-2xl"
            role="dialog"
            aria-label="Command palette"
          >
            <div className="flex items-center gap-2.5 border-b border-border px-4 py-3">
              {awaitingTitle || createTitle ? (
                <Add animate="none" className="size-4 flex-shrink-0 text-muted-foreground" />
              ) : (
                <Search animate="none" className="size-4 flex-shrink-0 text-muted-foreground" />
              )}
              <input
                ref={inputRef}
                value={query}
                onChange={(e) => setQuery(e.currentTarget.value)}
                onKeyDown={onInputKeyDown}
                placeholder={
                  awaitingTitle
                    ? "Task title… try “ship the deck tomorrow !high”"
                    : createTitle
                      ? "Pick a list…"
                      : listNameSpace !== null
                        ? "List name, then Enter…"
                        : spacePick !== null
                          ? "Pick a space…"
                          : "Search or jump to…"
                }
                className="w-full bg-transparent text-sm focus:outline-none"
              />
              <kbd className="hidden flex-shrink-0 rounded-md bg-muted px-1.5 py-0.5 text-micro text-muted-foreground sm:block">
                esc
              </kbd>
            </div>

            <div ref={listRef} className="max-h-[50vh] overflow-y-auto p-2">
              {awaitingTitle ? (
                <p className="px-3 py-6 text-center text-sm text-muted-foreground">
                  Type the task title and press{" "}
                  <ArrowEnter animate="none" className="inline size-3" />, you&apos;ll
                  pick the list next.
                </p>
              ) : items.length === 0 ? (
                <p className="px-3 py-6 text-center text-sm text-muted-foreground">
                  Nothing matches.
                </p>
              ) : (
                items.map((item, i) => {
                  const prev = items[i - 1];
                  const showGroup = !prev || prev.group !== item.group;
                  const Icon = item.icon;
                  return (
                    <div key={item.key}>
                      {showGroup && (
                        <p className="px-3 pb-1 pt-2.5 text-micro font-semibold uppercase tracking-wider text-muted-foreground">
                          {item.group}
                        </p>
                      )}
                      <button
                        type="button"
                        data-highlighted={i === highlight}
                        onClick={() => item.run()}
                        onMouseMove={() => setHighlight(i)}
                        className={cn(
                          "relative flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-left text-sm",
                          i === highlight && "text-accent-foreground",
                        )}
                      >
                        {/* One highlight that GLIDES between rows (the fluid-
                            functionalism magnetic-highlight idea) instead of a
                            background that teleports. Keyboard and mouse both
                            drive `highlight`, so they can never disagree —
                            and the moving pill shows the path your arrow keys
                            are taking. */}
                        {i === highlight && (
                          <motion.span
                            layoutId="palette-highlight"
                            transition={SPRING_LAYOUT}
                            aria-hidden
                            className="absolute inset-0 -z-10 rounded-lg bg-accent"
                          />
                        )}
                        {Icon ? (
                          <Icon className="size-4 flex-shrink-0 text-muted-foreground" />
                        ) : null}
                        <span className="min-w-0 flex-1 truncate">
                          {item.label}
                        </span>
                        {item.hint && (
                          <span className="flex-shrink-0 truncate text-xs text-muted-foreground">
                            {item.hint}
                          </span>
                        )}
                        {i === highlight && (
                          <ArrowEnter className="size-3 flex-shrink-0 text-muted-foreground" />
                        )}
                      </button>
                    </div>
                  );
                })
              )}
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
