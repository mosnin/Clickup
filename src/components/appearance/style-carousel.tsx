"use client";

import { useCallback, useEffect, useInsertionEffect, useRef, useState } from "react";
import { createAnimatable, type AnimatableObject } from "animejs";
import { scaled } from "@/lib/anime";
import { cn } from "@/lib/utils";

// A shelf of real things you scroll through.
//
// The point of it is that nothing here is a swatch or a specimen drawing of a
// look — every item is the actual component, rendered at a size you can judge,
// and the shelf makes comparing them a physical act rather than a reading
// comprehension exercise.
//
// **The magnification is driven by distance, per frame.** Each item is an
// `animatable` whose scale and lift follow how close its centre is to the
// shelf's centre, recomputed on scroll. That is anime.js's actual job in this
// codebase — driving values that no CSS transition can express — and it is the
// same trick the app dock uses. A cosine falloff rather than a linear one,
// because linear leaves a visible kink where the influence zone ends.
//
// **Scrolling is the interaction; clicking is the commit.** Snap points mean
// the shelf always comes to rest on an item, so "which one am I looking at" is
// never ambiguous, and the centred item is the one a keyboard Enter takes.
//
// **Reduced motion is not a lesser version.** `scaled()` returns 0 and the
// per-frame driver simply writes the resting values, so the shelf still snaps
// and still highlights — it just doesn't breathe.

/** How far from centre an item still feels the pull, as a fraction of width. */
const INFLUENCE = 0.55;
/** How much the centred item grows. Subtle: these are real components. */
const LIFT = 0.08;
/**
 * The hero shelf shrinks the SIDES instead of growing the centre. Growing is
 * how the centred card ended up physically lying on top of its neighbour — a
 * scale transform reserves no space. Scaling everything else down to at most
 * 1 means overlap is impossible by construction, and the centre still reads
 * as the biggest thing on screen.
 */
const HERO_SIDE_SCALE = 0.84;

export type CarouselItem = {
  id: string;
  label: string;
  hint?: string;
  render: () => React.ReactNode;
};

export function StyleCarousel({
  items,
  selectedId,
  onPick,
  itemWidth = 220,
  label,
  tone = "light",
  hero = false,
  onCentred,
}: {
  items: CarouselItem[];
  selectedId?: string;
  onPick: (id: string) => void;
  /**
   * Fixed so the shelf has a rhythm; content scales inside it. A string is a
   * CSS width (e.g. `min(72vw, 560px)`) so the hero card can be sized by the
   * viewport — a fixed 340px is how a card wider than a phone shipped.
   */
  itemWidth?: number | string;
  label: string;
  /** "dark" when the shelf sits on the ink screen — flips ring and text. */
  tone?: "light" | "dark";
  /**
   * One big centred carousel, the way a phone's set-up flow shows one choice
   * at a time: no per-item captions (the centred item is named once, by the
   * caller, in one place), dots underneath, side items peeking in at reduced
   * scale. The default stays the compact captioned shelf.
   */
  hero?: boolean;
  /** Fires as the shelf comes to rest over an item. */
  onCentred?: (id: string) => void;
}) {
  const trackRef = useRef<HTMLDivElement | null>(null);
  const onCentredRef = useRef(onCentred);
  const heroRef = useRef(hero);
  useInsertionEffect(() => {
    onCentredRef.current = onCentred;
    heroRef.current = hero;
  });
  const animatables = useRef<Map<string, AnimatableObject>>(new Map());
  const [centred, setCentred] = useState<string | null>(
    selectedId ?? items[0]?.id ?? null,
  );

  /** Recompute every item's scale from its distance to the shelf centre. */
  const drive = useCallback(() => {
    const track = trackRef.current;
    if (!track) return;
    const box = track.getBoundingClientRect();
    const mid = box.left + box.width / 2;
    const reach = Math.max(box.width * INFLUENCE, 1);

    let nearest: { id: string; d: number } | null = null;

    for (const child of Array.from(track.children)) {
      const id = (child as HTMLElement).dataset.itemId;
      if (!id) continue;
      const rect = child.getBoundingClientRect();
      const d = Math.abs(rect.left + rect.width / 2 - mid);
      if (!nearest || d < nearest.d) nearest = { id, d };

      // Cosine falloff to zero at `reach`, so there is no edge where the
      // effect stops abruptly.
      const t = Math.min(d / reach, 1);
      const pull = (Math.cos(t * Math.PI) + 1) / 2;
      const anim = animatables.current.get(id);
      if (anim) {
        anim.scale(
          heroRef.current
            ? HERO_SIDE_SCALE + (1 - HERO_SIDE_SCALE) * pull
            : 1 + LIFT * pull,
        );
        anim.opacity(0.45 + 0.55 * pull);
      }
    }

    if (nearest && nearest.id !== centred) {
      setCentred(nearest.id);
      onCentredRef.current?.(nearest.id);
    }
  }, [centred]);

  useEffect(() => {
    const track = trackRef.current;
    if (!track) return;
    // Snapshot the map for cleanup: the ref's `.current` can point at a fresh
    // map by the time this effect tears down.
    const anims = animatables.current;

    anims.clear();
    for (const child of Array.from(track.children)) {
      const id = (child as HTMLElement).dataset.itemId;
      if (!id) continue;
      anims.set(
        id,
        createAnimatable(child as HTMLElement, {
          scale: scaled(320),
          opacity: scaled(320),
          ease: "outQuad",
        }),
      );
    }

    drive();
    track.addEventListener("scroll", drive, { passive: true });
    const onResize = () => drive();
    window.addEventListener("resize", onResize);
    return () => {
      track.removeEventListener("scroll", drive);
      window.removeEventListener("resize", onResize);
      for (const anim of anims.values()) anim.revert();
      anims.clear();
    };
  }, [drive, items]);

  // Bring the chosen one into view when it changes from outside — picking in
  // one shelf can change what another shelf is showing.
  useEffect(() => {
    if (!selectedId) return;
    const el = trackRef.current?.querySelector<HTMLElement>(
      `[data-item-id="${CSS.escape(selectedId)}"]`,
    );
    el?.scrollIntoView({ behavior: "smooth", block: "nearest", inline: "center" });
  }, [selectedId]);

  return (
    <section aria-label={label}>
      <div
        className={cn(
          "flex snap-x snap-mandatory overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden",
          // The hero shelf lives in a sheet now, not on a screen, so its
          // breathing room is measured against ~58svh rather than a viewport.
          hero ? "gap-6 py-2" : "gap-4 px-[35%] pb-3 pt-2",
        )}
        // Symmetric by construction: exactly the space that centres the first
        // and last item, so the shelf reads as one object on the page's axis.
        style={
          hero
            ? {
                paddingInline:
                  typeof itemWidth === "number"
                    ? `calc(50% - ${itemWidth / 2}px)`
                    : `calc(50% - (${itemWidth}) / 2)`,
              }
            : undefined
        }
        ref={trackRef}
        role="listbox"
        aria-label={label}
        tabIndex={0}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            if (centred) onPick(centred);
          }
        }}
      >
        {items.map((item) => {
          const chosen = item.id === selectedId;
          return (
            <button
              aria-selected={chosen}
              className={cn(
                "flex shrink-0 snap-center flex-col text-left",
                // No ring in hero mode: the centre position IS the selection,
                // and a heavy outline around a floating card is a debug
                // affordance, not a design.
                hero
                  ? "rounded-3xl"
                  : cn(
                      "rounded-2xl p-2 transition-[box-shadow,outline-color] outline outline-2 outline-offset-2",
                      chosen
                        ? tone === "dark"
                          ? "outline-background"
                          : "outline-foreground"
                        : "outline-transparent",
                    ),
              )}
              data-item-id={item.id}
              key={item.id}
              onClick={() => onPick(item.id)}
              role="option"
              style={{ width: itemWidth }}
              title={item.hint}
              type="button"
            >
              {/* `inert`, not only pointer-events: a specimen is a PICTURE of
                  the renderer's output, and the real rows and links inside it
                  were still in the tab order and the accessibility tree — a
                  keyboard user could focus a task link inside what reads as a
                  swatch. inert removes both at once; the button wrapping this
                  is the one thing a press or a Tab should reach. */}
              <span className="pointer-events-none block" inert>
                {item.render()}
              </span>
              {/* The hero shelf names only the centred item, once, in the
                  caller's one place — a caption per card is the stacked-list
                  look this mode exists to not be. */}
              {!hero && (
                <>
                  <span className="mt-2 block truncate text-xs font-medium">
                    {item.label}
                  </span>
                  {item.hint && (
                    <span
                      className={cn(
                        "mt-0.5 block truncate text-tiny",
                        tone === "dark"
                          ? "text-background/50"
                          : "text-muted-foreground",
                      )}
                    >
                      {item.hint}
                    </span>
                  )}
                </>
              )}
            </button>
          );
        })}
      </div>

      {hero && (
        <div
          aria-hidden
          className="mt-1 flex items-center justify-center gap-2"
        >
          {items.map((item) => (
            <span
              className={cn(
                "size-1.5 rounded-full transition-all duration-300",
                item.id === centred
                  ? tone === "dark"
                    ? "w-4 bg-background"
                    : "w-4 bg-foreground"
                  : tone === "dark"
                    ? "bg-background/25"
                    : "bg-foreground/20",
              )}
              key={item.id}
            />
          ))}
        </div>
      )}
    </section>
  );
}
