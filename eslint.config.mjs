import nextVitals from "eslint-config-next/core-web-vitals";
import nextTypescript from "eslint-config-next/typescript";

// Next 16 removed `next lint`; `npm run lint` runs the ESLint CLI over src/,
// the directory `next lint` used to cover, with Next's flat configs.
const config = [
  ...nextVitals,
  ...nextTypescript,
  {
    // react-hooks 7's React Compiler rules. The app does not run the
    // compiler, but what these rules catch (impure renders, components made
    // during render, refs read while rendering, state set straight from an
    // effect) are bugs or wasted renders without it too. The rules that are
    // clean are errors. The three still being worked through are warnings so
    // new code sees them: 71 set-state-in-effect, 70 refs and 1 immutability
    // sites remain (npx eslint src). Lower the counts as files are touched.
    rules: {
      "react-hooks/purity": "error",
      "react-hooks/static-components": "error",
      "react-hooks/preserve-manual-memoization": "error",
      "react-hooks/immutability": "warn",
      "react-hooks/refs": "warn",
      "react-hooks/set-state-in-effect": "warn",
    },
  },
  {
    // Vendored chart primitives, pulled in from the @bklit shadcn registry.
    // They are upstream source we re-sync rather than code we author, so
    // rewriting their generics to satisfy our own rules would be lost on the
    // next `shadcn add`. Anything WE write on top of them lives outside this
    // directory and is held to the normal bar.
    files: ["src/components/charts/**", "src/components/cult/**"],
    // `operate/` is ours — the dispatcher that turns a panel definition
    // into one of these, plus the SVG shapes the library has no equivalent for.
    ignores: ["src/components/charts/operate/**"],
    rules: {
      "@typescript-eslint/no-explicit-any": "off",
      "@typescript-eslint/no-unused-vars": "off",
      "react-hooks/exhaustive-deps": "off",
      // Same reason: the compiler rules would have us rewrite upstream
      // animation code (refs read in render, state synced in effects) that
      // the next sync would put back.
      "react-hooks/purity": "off",
      "react-hooks/refs": "off",
      "react-hooks/set-state-in-effect": "off",
      "react-hooks/immutability": "off",
      "react-hooks/static-components": "off",
      "react-hooks/preserve-manual-memoization": "off",
    },
  },
];

export default config;
