import { it, expect } from "vitest";
import { coversManifest } from "../convex/reviewCoverage";
it("keeps failed, absent, duplicate and unevaluated checks out of positive decisions", () => {
  const required = [
    "current",
    "independent",
    "singleWrite",
    "singleReservation",
    "withdrawalHandled",
  ];
  const all = required.map((key) => ({ key, result: "pass" }));
  expect(coversManifest(required, [...all].reverse())).toBe(true);
  expect(coversManifest([], [])).toBe(false);
  for (let i = 0; i < required.length; i++) {
    const rest = all.filter((_, n) => n !== i);
    expect(coversManifest(required, rest)).toBe(false);
    expect(coversManifest(required, [...rest, rest[0]])).toBe(false);
    expect(
      coversManifest(required, [...rest, { key: "extra", result: "pass" }]),
    ).toBe(false);
  }
  for (let code = 0; code < 243; code++) {
    const items = required.map((key, i) => ({
      key,
      result: ["pass", "neutral", "fail"][Math.floor(code / 3 ** i) % 3],
    }));
    expect(coversManifest(required, items)).toBe(code === 0);
  }
});
