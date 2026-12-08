/**
 * Generative UI on the server: the checks a program passes before it is stored on a message, and the
 * vocabulary as text for the MCP tool that posts one. Framework-free (lang-core, no React). See Podium's docs/GENUI.md.
 *
 * A message stays a message: `body` is always there and always readable on its own (search, notifications,
 * mentions, embeddings, old clients). The program rides beside it in `ui` as `{ type: "genui", v: 1,
 * program }`. Anything we can't vouch for is refused, and the body is what people see.
 *
 * Operate's agents run their own models and reach Operate over MCP, so there is no system prompt to build
 * here: they learn the vocabulary from `add_comment`'s `ui` description, which is `genuiSignatures`.
 */
import { createLibrary, createParser, defineComponent, type ParseResult } from "@openuidev/lang-core";
import { OPERATE_COMPONENTS } from "./operate";
import type { GenuiCard } from "./client";
import { build, type Define, type Defined, ROOT } from "./vocabulary";

export type { GenuiCard } from "./client";

/** Programs over this are refused: a reply, not a report. */
export const MAX_PROGRAM = 12_000;
const MAX_STATEMENTS = 160;

const built = build(defineComponent as unknown as Define<Defined>, {}, OPERATE_COMPONENTS);
export const library = createLibrary({ id: "operate-chat", root: built.root, components: built.components as never });
const parser = createParser(library.toJSONSchema(), ROOT);

/** The component signatures, generated from the library (the `ui` description of the MCP tool). */
export const genuiSignatures: string = Object.values(library.toSpec().components)
  .map((c) => c.signature)
  .join("\n");

/** What an agent is told about `ui` on add_comment. Built here so the tool never retypes the vocabulary. */
export const GENUI_TOOL_DESCRIPTION = [
  "Optional small interactive card under your words (channel messages only), written in openui-lang:",
  "one statement per line, root = Card([...]) first, arguments positional. The body must still answer on its own.",
  "Only values from the conversation or a tool result; never invent figures, ids or links. Components:",
  genuiSignatures,
].join("\n");

export type Checked = { ok: true; card: GenuiCard; result: ParseResult; warnings: string[] } | { ok: false; reason: string };

/**
 * Accept a program only if it can be drawn and does nothing but draw: it parses to a Card, it reads no data
 * (no Query, no Mutation), and it fits. Unknown components and bad props are not fatal: the renderer drops
 * the smallest broken piece, so they come back as warnings.
 */
export function checkProgram(program: unknown): Checked {
  if (typeof program !== "string" || !program.trim()) return { ok: false, reason: "The UI program is empty" };
  const src = program.trim();
  if (src.length > MAX_PROGRAM) return { ok: false, reason: `The UI program is over ${MAX_PROGRAM} characters` };
  let result: ParseResult;
  try {
    result = parser.parse(src);
  } catch {
    return { ok: false, reason: "The UI program couldn't be read" };
  }
  if (result.meta.statementCount > MAX_STATEMENTS) return { ok: false, reason: "The UI program is too long" };
  if (result.queryStatements.length || result.mutationStatements.length) return { ok: false, reason: "UI in messages can't read or change data (no Query or Mutation)" };
  if (!result.root || result.root.typeName !== ROOT) return { ok: false, reason: `The UI program must start with root = ${ROOT}(...)` };
  const warnings = result.meta.errors.map((e) => `${e.code}${e.component ? ` ${e.component}` : ""}: ${e.message}`);
  return { ok: true, card: { type: "genui", v: 1, program: src }, result, warnings };
}
