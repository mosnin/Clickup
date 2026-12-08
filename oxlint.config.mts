import { defineConfig } from "oxlint";
import { withBaseline } from "outtrue";
import recommended from "outtrue/configs/recommended.json" with { type: "json" };
import baseline from "./lint/design-system-baseline.json" with { type: "json" };

// Design-system rules (outtrue's recommended set) and nothing else: Oxlint's
// own correctness rules stay off so this check means one thing, and ESLint
// (`npm run lint`) stays the code linter. Primitives are src/components/ui.
//
// The baseline holds the violations that predate these rules. A file may not
// go over its count, and a file under its count fails until the count is
// lowered, so the baseline only shrinks. After fixing violations, rewrite it
// with `npm run lint:ds:baseline`. The baseline needs this TypeScript config
// (a JSON config cannot import it), and Oxlint reads one config per folder.
export default defineConfig(
  withBaseline(
    {
      extends: [recommended],
      categories: { correctness: "off" },
      ignorePatterns: ["tests/**", "scripts/**", "public/**", "convex/_generated/**", "mcp/**"],
      settings: {
        "design-system": {
          primitives: "@/components/ui",
        },
      },
      rules: {
        // The generated Jiggicons folder (npm run icons) sits under the
        // primitives: a Button may draw an icon, an icon draws nothing else.
        "design-system/one-way-imports": [
          "error",
          { layers: ["src/components/jiggicons", "src/components/ui", "src/components", "src/app"] },
        ],
      },
    },
    baseline,
  ),
);
