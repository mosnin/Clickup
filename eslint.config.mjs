import nextVitals from "eslint-config-next/core-web-vitals";
import nextTypescript from "eslint-config-next/typescript";

// Next 16 removed `next lint`; `npm run lint` runs the ESLint CLI over src/,
// the directory `next lint` used to cover, with Next's flat configs.
const config = [
  ...nextVitals,
  ...nextTypescript,
  {
    // eslint-config-next 16 brings react-hooks 7, whose React Compiler rules
    // flag 269 existing sites. The app does not run the compiler, and these
    // rules were not part of the bar under Next 15; adopting them is its own
    // change, made file by file with the behaviour checked, not a side effect
    // of a security upgrade.
    rules: {
      "react-hooks/refs": "off",
      "react-hooks/set-state-in-effect": "off",
      "react-hooks/purity": "off",
      "react-hooks/static-components": "off",
      "react-hooks/preserve-manual-memoization": "off",
      "react-hooks/immutability": "off",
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
    },
  },
];

export default config;
