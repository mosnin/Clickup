// Architecture rules for `npm run lint:arch` (scripts/lint-arch.mjs). Each
// rule encodes one mechanical sentence from CLAUDE.md, quoted in `doc`. The
// design system is `npm run lint:ds`; ESLint covers JSX entities and hooks.
//
// Rule shapes: `imports` (forbidden module specifiers), `calls` (forbidden
// function calls), `jsxAttributes`, `pattern` (regex over code with comments
// blanked), `path` (a file matching `files` must not exist), `check` (custom).
// `files` / `exclude` are globs from the repo root.

import { execFileSync } from "node:child_process";

const TESTS = ["**/*.test.ts", "**/*.test.tsx"];
const APP = ["src/**/*.{ts,tsx,js,mjs}"];

// Icon libraries other than Jiggicons. morphicons is here too: it drew
// lucide's geometry, so it was a second icon set behind a different name.
const ICON_LIBRARIES =
  /^(lucide-react(-native)?(\/.*)?|lucide(\/.*)?|morphicons(\/.*)?|@tabler\/icons.*|@phosphor-icons\/.*|react-icons(\/.*)?|@heroicons\/.*|@hugeicons\/.*|@radix-ui\/react-icons|@expo\/vector-icons(\/.*)?|@keyline-icons\/.*|@remixicon\/.*)$/;
// Sparkle and lightning, in every spelling an icon id or component name takes.
// A plain `star` is allowed (rating, favourite); `stars` is the sparkle cluster.
const BANNED_ICON = /sparkle|magic|wand|lightning|zap|flash|thunder|bolt|star-?burst|^stars$/i;
const BANNED_EMOJI = /✨|⚡|\u{1FA84}|\u{1F31F}|\u{1F4AB}/u;
const JIGGICON_SOURCES = /^(@\/components\/jiggicons(\/.*)?|jiggicons(-react)?(\/.*)?)$/;

const config = {
  rules: [
    {
      id: "identity-not-clerk",
      doc: 'CLAUDE.md, Identity: "Components never import Clerk: client code asks `useIdentity()` / renders `<AccountButton />` from `src/lib/identity.tsx`; server code asks `src/lib/identity-server.ts`."',
      files: APP,
      // The identity modules themselves, the provider that mounts Clerk, the
      // proxy that gates routes, and the Clerk-hosted sign-in pages.
      exclude: ["src/lib/identity.tsx", "src/lib/identity-server.ts", "src/app/providers.tsx", "src/proxy.ts", "src/app/(auth)/**"],
      imports: [/^@clerk\//],
      message: "ask src/lib/identity (useIdentity, AccountButton) or src/lib/identity-server instead of Clerk",
    },
    {
      id: "no-clerk-webhook-route",
      doc: 'CLAUDE.md, Things AI assistants should not do: "Don\'t add an `api/webhooks/clerk` route in Next.js. The webhook lives in Convex\'s HTTP router (`convex/http.ts`)."',
      files: ["src/app/api/webhooks/clerk/**"],
      path: true,
      message: "the Clerk webhook lives in convex/http.ts, not in Next.js",
    },
    {
      id: "clerk-sync-is-internal",
      doc: 'CLAUDE.md, Things AI assistants should not do: "Don\'t make `users.upsertFromClerk` a public mutation." and Authorization: "`users.upsertFromClerk`, `users.deleteFromClerk` ... Never expose them."',
      files: ["convex/users.ts"],
      check: (file, { code }) =>
        ["upsertFromClerk", "deleteFromClerk"]
          .filter((name) => !new RegExp(`export const ${name} = internalMutation\\(`).test(code(file)))
          .map((name) => ({ line: 1, message: `users.${name} must be an internalMutation` })),
    },
    {
      id: "generated-api-via-alias",
      doc: 'CLAUDE.md, Conventions: "Typed `api`/`Doc`/`Id` come from `convex/_generated/`, imported via the `@convex/*` path alias."',
      files: APP,
      imports: [/^(\.\.\/)+convex\/_generated(\/|$)/],
      message: 'import convex/_generated through "@convex/_generated/..."',
    },
    {
      id: "no-state-library",
      doc: 'CLAUDE.md, Things AI assistants should not do: "Don\'t introduce a new state library (Redux, Zustand, etc.) for data that should live in Convex."',
      files: [...APP, "convex/**/*.ts"],
      imports: [/^(redux|react-redux|@reduxjs\/.*|zustand(\/.*)?|jotai(\/.*)?|mobx(-react.*)?|recoil|valtio(\/.*)?|xstate|@xstate\/.*)$/],
      message: "persistent state round-trips through Convex; local UI state is useState",
    },
    {
      id: "no-browser-ably",
      doc: 'CLAUDE.md, Messaging: "The browser never bundles the Ably SDK: `realtime.chatSubscribeToken` ... mints a subscribe-only, single-channel token, and `useAblyChannel` opens an `EventSource` against Ably\'s SSE endpoint."',
      files: APP,
      exclude: ["src/app/api/**"],
      imports: [/^ably(\/.*)?$/],
      message: "the browser reads Ably over SSE (src/lib/use-ably-channel.ts); the SDK stays server-side",
    },
    {
      id: "no-window-dialogs",
      doc: 'CLAUDE.md, Feedback system: "Never use `window.prompt`/`window.confirm`/`window.alert`."',
      files: APP,
      exclude: TESTS,
      member: true,
      calls: ["window.prompt", "window.confirm", "window.alert", "prompt", "confirm", "alert"],
      message: "name things with InlineCreate, confirm destructive actions with an undo toast",
    },
    {
      id: "no-dots",
      doc: 'CLAUDE.md, Brand system: "No dots or pulsing dots. The only acceptable dot shows whether a human is online (and when they were last online). Use a word, a count, or nothing."',
      files: ["src/**/*.{tsx,css}"],
      // Human presence in Chat is the one allowed dot; it never draws for an agent.
      exclude: [...TESTS, "src/components/chat/presence/presence-dot.tsx", "src/components/chat/presence/presence-row.tsx", "src/components/ui/avatar.tsx", "src/components/ui/badge.tsx"],
      pattern: /(?![^"`\n]*(?:transition-transform|translate-x))(?<![\w-])(?:size-(?:1|1\.5|2|2\.5|3)|h-(?:1|1\.5|2|2\.5|3) w-(?:1|1\.5|2|2\.5|3))(?![\w./-])[^"`\n]*\brounded-full\b|\brounded-full\b[^"`\n]*(?<![\w-])size-(?:1|1\.5|2|2\.5|3)(?![\w./-])|animate-ping|\b(?:StatusDot|UnreadDot|PriorityDot|LedDot|chat-dot|live-dot)\b/,
      message: "dots are for human presence only; use a word, a count, or nothing",
    },
    {
      id: "no-utc-date-slice",
      doc: 'CLAUDE.md, Feedback system: "Use ... the date-input helpers from `@/lib/dates` (never `toISOString().slice(0, 10)` - it\'s off by a day across timezones)."',
      files: APP,
      exclude: TESTS,
      pattern: /toISOString\(\)\.slice\(\s*0\s*,\s*10\s*\)/,
      message: "use the local-time helpers in src/lib/dates",
    },
    {
      id: "no-cdn-fonts",
      doc: 'CLAUDE.md, Brand system: "Never load a font from a CDN - bundle it via `next/font/local`."',
      files: ["src/**/*.{ts,tsx,css}", "public/**/*.{html,css}"],
      pattern: /fonts\.(googleapis|gstatic)\.com|use\.typekit\.net|fonts\.bunny\.net|next\/font\/google/,
      message: "bundle fonts with next/font/local",
    },
    {
      id: "no-tippy",
      doc: 'CLAUDE.md, Pages editor: "Positioning goes through the shared `createSuggestionRenderer`/`SelectionToolbar` (editor coordinates), not tippy - and neither is the drag handle (`drag-handle.ts` is hand-rolled because `@tiptap/extension-drag-handle` depends on tippy.js)."',
      files: APP,
      imports: [/^(tippy\.js|@tippyjs\/.*|@tiptap\/extension-drag-handle(-react)?)$/],
      message: "position editor popups with createSuggestionRenderer / SelectionToolbar",
    },
    {
      id: "no-eval-in-convex",
      doc: 'CLAUDE.md, Data model: "Formulas are parsed by a hand-rolled recursive-descent parser (never `eval`)."',
      files: ["convex/**/*.ts"],
      exclude: ["convex/_generated/**"],
      calls: ["eval", "Function"],
      check: (file, { code, lineOf }) =>
        [...code(file).matchAll(/\bnew\s+Function\s*\(/g)].map((m) => ({ line: lineOf(code(file), m.index), message: "no new Function() in Convex" })),
      message: "no eval in Convex; formulas go through the parser in convex/_customFields.ts",
    },
    {
      id: "message-bodies-are-react-nodes",
      doc: 'CLAUDE.md, Three inline tokens: "Message bodies render through `src/components/dashboard/message-body.tsx`, which builds React nodes, not an HTML string - there is no `dangerouslySetInnerHTML`." The chat transcript and bridge bodies state the same rule in their headers.',
      // Generated cards under a message (src/components/genui) are message bodies too: agents write them.
      files: ["src/components/dashboard/message-body.tsx", "src/components/chat/transcript/message-row.tsx", "src/components/chat/bridge/bridge-body.tsx", "src/components/genui/**/*.tsx"],
      jsxAttributes: ["dangerouslySetInnerHTML"],
      message: "message bodies are built as React nodes; never inject HTML",
    },
    {
      id: "marketing-motion-is-gsap",
      doc: 'CLAUDE.md, Marketing site v2: "All motion goes through GSAP, not Framer/`motion.tsx` - `src/components/marketing/gsap.tsx` is the one vocabulary."',
      files: ["src/app/(marketing)/**/*.{ts,tsx}", "src/components/marketing/**/*.{ts,tsx}"],
      imports: [/^(motion(\/.*)?|framer-motion|@\/components\/motion)$/],
      message: "marketing motion uses src/components/marketing/gsap.tsx",
    },
    {
      id: "icons-are-jiggicons",
      doc: 'Admetos icon policy, Source: "Every icon in every product UI ... is a Jiggicon. Swap one for one: never add an icon where there was none, never keep a second icon set." Icons come from the generated src/components/jiggicons folder (scripts/sync-jiggicons.mjs) or the jiggicons-react runtime.',
      files: [...APP, "convex/**/*.{ts,tsx}"],
      imports: [ICON_LIBRARIES],
      message: 'import icons from "@/components/jiggicons" (add the id to jiggicons.icons.json)',
    },
    {
      id: "no-sparkle-or-lightning-icons",
      doc: 'Admetos icon policy, Banned everywhere: "Sparkle and lightning icons are banned application wide, in every variant ... any icon whose id or name contains: sparkle, sparkles, magic, wand, star-burst used as \\"AI\\", lightning, zap, flash, thunder, bolt." AI and agent concepts use `agents` or `bot`.',
      files: [...APP, "jiggicons.icons.json"],
      check: (file, { ts, ast, source, lineOf }) => {
        if (file.endsWith(".json")) {
          let ids = [];
          try {
            ids = JSON.parse(source(file)).icons ?? [];
          } catch {
            return [{ line: 1, message: "jiggicons.icons.json does not parse" }];
          }
          return ids.filter((id) => BANNED_ICON.test(id)).map((id) => ({ line: 1, message: `banned icon "${id}" in the manifest` }));
        }
        const hits = [];
        for (const stmt of ast(file).statements) {
          if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
          if (!JIGGICON_SOURCES.test(stmt.moduleSpecifier.text)) continue;
          const named = stmt.importClause?.namedBindings;
          const names = [stmt.importClause?.name?.text];
          if (named && ts.isNamedImports(named)) for (const el of named.elements) names.push(el.propertyName?.text, el.name.text);
          for (const name of names.filter(Boolean)) {
            if (BANNED_ICON.test(name.replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase()) || BANNED_ICON.test(name)) {
              hits.push({ line: lineOf(source(file), stmt.getStart()), message: `banned icon "${name}": AI and agent concepts use Agents or Bot; "fast" gets no icon` });
            }
          }
        }
        return hits;
      },
    },
    {
      id: "no-sparkle-or-lightning-emoji",
      doc: 'Admetos icon policy, Banned everywhere: "emoji and symbols in UI strings: ✨ ⚡ \u{1FA84} \u{1F31F} \u{1F4AB}."',
      files: [...APP, "convex/**/*.ts"],
      exclude: ["convex/_generated/**"],
      pattern: BANNED_EMOJI,
      message: "no sparkle or lightning emoji in the product",
    },
    {
      id: "env-example-tracked",
      doc: 'CLAUDE.md, Things AI assistants should not do: "Don\'t gitignore `.env.example` - it\'s the template."',
      files: [".gitignore"],
      check: (file, { root }) => {
        try {
          execFileSync("git", ["check-ignore", "-q", ".env.example"], { cwd: root });
          return [{ line: 1, message: ".env.example is gitignored" }];
        } catch {
          return [];
        }
      },
    },
  ],
};

export default config;
