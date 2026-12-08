import { describe, expect, it } from "vitest";
import config from "../lint/architecture.mjs";

// The no-dots rule is a regex, and a regex can drift away from the markup it
// was written for. These are the shapes the board, rows and chips actually
// used to draw, so a change to the pattern that stops catching one fails here.

// The config is typed through allowJs; read the rule's pattern from it as is.
const rule = config.rules.find((r) => r.id === "no-dots");
if (!rule || !("pattern" in rule) || !(rule.pattern instanceof RegExp)) {
  throw new Error("lint/architecture.mjs has no no-dots pattern");
}
const pattern = rule.pattern;

describe("no-dots", () => {
  it("catches the board column's status-colour mark", () => {
    expect(pattern.test(`className="inline-block size-2 flex-shrink-0 rounded-full"`)).toBe(true);
  });

  it("catches the same mark written the other way round or with h-/w-", () => {
    expect(pattern.test(`className="rounded-full size-1.5 bg-foreground"`)).toBe(true);
    expect(pattern.test(`className="h-2 w-2 rounded-full"`)).toBe(true);
    expect(pattern.test(`<PriorityDot priority="high" />`)).toBe(true);
    expect(pattern.test(`className="animate-ping"`)).toBe(true);
  });

  it("leaves round controls and switch thumbs alone", () => {
    expect(pattern.test(`className="tap-target inline-flex size-6 rounded-full"`)).toBe(false);
    expect(pattern.test(`className="size-3 rounded-full transition-transform translate-x-3"`)).toBe(false);
  });
});
