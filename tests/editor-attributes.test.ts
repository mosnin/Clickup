import { mergeAttributes } from "@tiptap/core";
import { describe, expect, it } from "vitest";

// The page editor renders its nodes through mergeAttributes (page-link.ts,
// blocks.ts). Attributes parsed from stored content must never become
// inherited DOM attributes, or a crafted `__proto__` key turns into an
// event handler on render (GHSA-cp6q-959q-f8rh, fixed in @tiptap/core 2.27.3).
describe("editor attribute merging", () => {
  it("does not lift a __proto__ key into inherited attributes", () => {
    const hostile = JSON.parse('{"__proto__":{"onclick":"alert(1)"}}');
    const merged = mergeAttributes({ class: "page-wikilink" }, hostile);
    expect(Object.getPrototypeOf(merged)).toBe(Object.prototype);
    expect("onclick" in merged).toBe(false);
    const keys: string[] = [];
    for (const key in merged) keys.push(key);
    expect(keys).not.toContain("onclick");
  });
});
