/** What the browser needs: the vocabulary and Operate's components, without the parser the server runs. */
export { build, CORE, CORE_NAMES, LIMITS, ROOT, safeHref, type Define, type Defined, type DomainComponent } from "./vocabulary";
export { OPERATE_COMPONENTS } from "./operate";

/** The card a message carries: the program alone, rebuilt and checked by the server before it is stored. */
export type GenuiCard = { type: "genui"; v: 1; program: string };

export const isGenui = (ui: unknown): ui is GenuiCard =>
  !!ui && typeof ui === "object" && (ui as { type?: unknown }).type === "genui" && typeof (ui as { program?: unknown }).program === "string";
