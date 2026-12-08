import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { checkText } from "../scripts/lint-arch.mjs";

// The icon guard (lint/architecture.mjs, `npm run lint:arch`). A guard that
// was never seen to fail proves nothing, so each rule is run here against the
// exact violation it exists for, and against the code that should pass.

type Hit = { line: number; message: string };
const run = (id: string, file: string, text: string): Hit[] => checkText(id, file, text);

describe("icons are Jiggicons", () => {
  it("fails on a lucide import", () => {
    const hits = run(
      "icons-are-jiggicons",
      "src/components/example.tsx",
      'import { Plus } from "lucide-react";\nexport const A = () => <Plus />;\n',
    );
    expect(hits).toHaveLength(1);
    expect(hits[0].message).toContain('"lucide-react"');
  });

  it("fails on the other icon libraries, morphicons included", () => {
    for (const spec of ["@tabler/icons-react", "react-icons/fa", "@heroicons/react/24/solid", "@radix-ui/react-icons", "morphicons/react"]) {
      expect(run("icons-are-jiggicons", "src/x.tsx", `import { A } from "${spec}";\n`), spec).toHaveLength(1);
    }
  });

  it("passes the generated folder and the runtime", () => {
    expect(run("icons-are-jiggicons", "src/x.tsx", 'import { Plus } from "@/components/jiggicons";\nimport type { JiggiconComponent } from "jiggicons-react";\n')).toEqual([]);
  });
});

describe("no sparkle or lightning", () => {
  it("fails on a Sparkles icon", () => {
    const hits = run(
      "no-sparkle-or-lightning-icons",
      "src/components/example.tsx",
      'import { Sparkles, Plus } from "@/components/jiggicons";\n',
    );
    expect(hits).toHaveLength(1);
    expect(hits[0].message).toContain("Sparkles");
  });

  it("fails on lightning under any name, and on an alias", () => {
    expect(run("no-sparkle-or-lightning-icons", "src/x.tsx", 'import { Zap } from "jiggicons-react";\n')).toHaveLength(1);
    expect(run("no-sparkle-or-lightning-icons", "src/x.tsx", 'import { Bot as MagicWand } from "@/components/jiggicons";\n')).toHaveLength(1);
    expect(run("no-sparkle-or-lightning-icons", "src/x.tsx", 'import { LightningBolt } from "@/components/jiggicons";\n')).toHaveLength(1);
  });

  it("fails on a banned id in the manifest", () => {
    const hits = run("no-sparkle-or-lightning-icons", "jiggicons.icons.json", JSON.stringify({ icons: ["plus", "magic-wand"] }));
    expect(hits).toHaveLength(1);
    expect(hits[0].message).toContain("magic-wand");
  });

  it("allows a plain star and the agent glyphs", () => {
    expect(run("no-sparkle-or-lightning-icons", "src/x.tsx", 'import { Star, Bot, Agents } from "@/components/jiggicons";\n')).toEqual([]);
  });

  it("fails on a sparkle in a string", () => {
    const hits = run("no-sparkle-or-lightning-emoji", "src/components/example.tsx", 'export const label = "New ✨";\n');
    expect(hits).toHaveLength(1);
  });

  it("fails on every banned symbol, and not on an ordinary emoji", () => {
    for (const glyph of ["⚡", "\u{1FA84}", "\u{1F31F}", "\u{1F4AB}"]) {
      expect(run("no-sparkle-or-lightning-emoji", "convex/x.ts", `export const s = "${glyph}";\n`), glyph).toHaveLength(1);
    }
    expect(run("no-sparkle-or-lightning-emoji", "src/x.ts", 'export const s = "\u{1F44D}";\n')).toEqual([]);
  });
});

describe("the baseline", () => {
  it("grandfathers no icon violation", () => {
    // lint:arch itself runs these rules over the whole repository before the
    // suite; what it cannot see is a baseline entry quietly allowing one.
    const baseline = JSON.parse(readFileSync("lint/architecture-baseline.json", "utf8"));
    expect(Object.keys(baseline).filter((id) => /icon|sparkle/.test(id))).toEqual([]);
  });
});
