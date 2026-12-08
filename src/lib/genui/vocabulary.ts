/**
 * The generative UI vocabulary: every component an agent may put in a chat message.
 *
 * This file is the one place a component's name, description and props are written. Convex builds the
 * validator and the MCP tool description from it (index.ts); the browser builds the renderer from it
 * (src/components/genui). Nothing is retyped anywhere else, so what agents are taught, what the server
 * accepts and what the browser draws cannot drift apart.
 *
 * Vendored unchanged from Podium's packages/genui (the shared core, see Podium's docs/GENUI.md): change it there and here
 * together.
 *
 * The vocabulary is closed and that is a security boundary: agents write these programs, and they may have
 * read a hostile document first. No prop is a script, markup, a style, an action or a URL that is fetched.
 * The one URL (Link) is only ever an https link a person clicks. Buttons and forms speak through the host
 * (they post a message as the person who pressed them); privileged cards (Task here; Approval and Call in Podium) carry only an id
 * and load everything else from the server, access-checked.
 *
 * Props are POSITIONAL in OpenUI Lang (the key order below is the argument order). Never reorder or remove a
 * prop: stored messages would change meaning. Add new props at the end, optional. See Podium's docs/GENUI.md.
 */
import { z } from "zod";

/** The parts of a defined component the vocabulary needs: lang-core's and react-lang's both fit. */
export interface Defined {
  name: string;
  ref: z.ZodType;
}

/** lang-core's `defineComponent` (server, `component: null`) or react-lang's (browser, a React renderer). */
export type Define<D extends Defined = Defined> = (config: { name: string; description: string; props: z.ZodObject; component: never }) => D;

/** A product's own component, added to the blocks a Card may hold. Same rules as the core. */
export interface DomainComponent {
  name: string;
  description: string;
  props: z.ZodObject;
}

export const ROOT = "Card";

const tone = z.enum(["default", "muted"]);

/** Leaf and container definitions, in the order the prompt lists them. Children are filled in by `build`. */
export const CORE = {
  Text: { description: "A paragraph. Plain text, no markdown. tone muted is for secondary notes.", props: z.object({ text: z.string(), tone: tone.optional() }) },
  Callout: {
    description: "A short highlighted note. info for context, success for something done, warning for a risk, danger for something broken.",
    props: z.object({ text: z.string(), tone: z.enum(["info", "success", "warning", "danger"]).optional(), title: z.string().optional() }),
  },
  Status: {
    description: "The state of one piece of work: a deploy, a task, a request. detail is one line on why.",
    props: z.object({ title: z.string(), state: z.enum(["done", "working", "waiting", "blocked", "failed"]), detail: z.string().optional() }),
  },
  Metric: {
    description: "One figure. value is preformatted text (\"$1.2M\", \"42%\"). change is preformatted too (\"+8% vs last week\").",
    props: z.object({ label: z.string(), value: z.string(), change: z.string().optional(), trend: z.enum(["up", "down", "flat"]).optional() }),
  },
  Field: { description: "One label and value of a record.", props: z.object({ label: z.string(), value: z.string() }) },
  Table: {
    description: "Records in rows. columns are the headers; each row has one cell per column. Numbers are right aligned. Up to 50 rows and 8 columns are shown.",
    props: z.object({ columns: z.array(z.string()), rows: z.array(z.array(z.union([z.string(), z.number(), z.null()]))), caption: z.string().optional() }),
  },
  Chart: {
    description: "A small chart. bar compares categories, line shows a trend over ordered labels, donut shows shares of a whole. labels and values have the same length. unit is appended to values (\"%\", \"ms\").",
    props: z.object({ kind: z.enum(["bar", "line", "donut"]), labels: z.array(z.string()), values: z.array(z.number()), unit: z.string().optional() }),
  },
  Check: { description: "One checklist item.", props: z.object({ text: z.string(), done: z.boolean(), owner: z.string().optional() }) },
  Event: {
    description: "One step in a timeline. at is preformatted (\"Tue 14:02\"). state done for past, current for now, upcoming for later.",
    props: z.object({ title: z.string(), at: z.string().optional(), detail: z.string().optional(), state: z.enum(["done", "current", "upcoming"]).optional() }),
  },
  Diff: { description: "A before and after of a short text (a config line, a sentence, a value). Lines are compared.", props: z.object({ before: z.string(), after: z.string(), label: z.string().optional() }) },
  Code: { description: "Code or a command, shown monospace with a copy button. Never for prose.", props: z.object({ code: z.string(), language: z.string().optional() }) },
  Link: { description: "A link the person can open. url must be https. Only links you were given or found, never guessed.", props: z.object({ title: z.string(), url: z.string(), description: z.string().optional() }) },
  Input: {
    description: "One form field. name is the key in the answer. choice needs options.",
    props: z.object({
      name: z.string(),
      label: z.string(),
      kind: z.enum(["text", "longtext", "number", "email", "date", "choice"]).optional(),
      options: z.array(z.string()).optional(),
      required: z.boolean().optional(),
    }),
  },
  Reply: { description: "A suggested reply button. Pressing it sends message (or label) as the person.", props: z.object({ label: z.string(), message: z.string().optional() }) },
} satisfies Record<string, { description: string; props: z.ZodObject }>;

/** Containers: name → (child component, description, the props after the child list). */
const LISTS = {
  Metrics: { child: "Metric", description: "A row of figures, 2 to 4 is best." },
  Fields: { child: "Field", description: "Details of one record as label and value pairs." },
  Checklist: { child: "Check", description: "A list of things to do or done." },
  Timeline: { child: "Event", description: "What happened or will happen, in order." },
  Replies: { child: "Reply", description: "Up to 4 suggested replies, shown as buttons. Use when the next step is a short choice." },
} as const;

export type CoreName = keyof typeof CORE | keyof typeof LISTS | "Form" | typeof ROOT;

/** Every name the core defines, for guards and docs. */
export const CORE_NAMES: readonly string[] = [ROOT, ...Object.keys(CORE), ...Object.keys(LISTS), "Form"];

/**
 * Define the whole library with the given `define` (and renderers by name). The same call runs on the
 * server, with lang-core and no renderers, and in the browser, with react-lang and React components.
 */
export function build<D extends Defined>(define: Define<D>, renderers: Record<string, unknown> = {}, domain: readonly DomainComponent[] = []): { components: D[]; root: string } {
  const def = (name: string, description: string, props: z.ZodObject) => define({ name, description, props, component: (renderers[name] ?? null) as never });
  const leaf = Object.fromEntries(Object.entries(CORE).map(([name, d]) => [name, def(name, d.description, d.props)])) as Record<keyof typeof CORE, D>;
  const lists = Object.entries(LISTS).map(([name, l]) => def(name, l.description, z.object({ items: z.array(leaf[l.child].ref) })));
  const form = def(
    "Form",
    "Questions for the person, answered in place. Pressing submit sends the answers as their reply. Use only when you need several answers at once.",
    z.object({ fields: z.array(leaf.Input.ref), submit: z.string() }),
  );
  const domainDefs = domain.map((d) => def(d.name, d.description, d.props));
  const blockNames: (keyof typeof CORE)[] = ["Text", "Callout", "Status", "Table", "Chart", "Diff", "Code", "Link"];
  const blocks = [...blockNames.map((n) => leaf[n]), ...lists, form, ...domainDefs];
  const card = def(
    ROOT,
    "The root of every UI reply. One per message. title is optional and short.",
    z.object({ children: z.array(z.union(blocks.map((b) => b.ref) as [z.ZodType, z.ZodType, ...z.ZodType[]])), title: z.string().optional() }),
  );
  return { components: [card, ...blocks, ...Object.values(leaf).filter((c) => !blocks.includes(c))], root: ROOT };
}

/** Limits the renderer clamps to (props are never rejected for size; the message is). */
export const LIMITS = { tableRows: 50, tableColumns: 8, chartPoints: 24, replies: 4, formFields: 8, text: 2_000 } as const;

/** Only https links, and never with credentials in them. Anything else renders as plain text. */
export function safeHref(url: string): string | null {
  try {
    const u = new URL(url);
    if (u.protocol !== "https:" || u.username || u.password) return null;
    return u.href;
  } catch {
    return null;
  }
}
