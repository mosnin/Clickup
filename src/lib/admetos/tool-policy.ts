import manifest from "../../../public/.well-known/admetos-app.json";
import {
  ADMETOS_AGENT_READ_SCOPE,
  ADMETOS_AGENT_WRITE_SCOPE,
} from "@convex/_admetos";
import { ADMETOS_APP_ID } from "@convex/_admetosBus";
import { parseUrn, type OperateKind } from "@convex/_admetosObjects";

// What each tool at /api/mcp does, for the Admetos policy plane (ADR 0025,
// ADR 0026). The manifest's `mcp.tools` is the one copy: the gateway trusts it
// and never the caller, and treats a tool left out as destructive and
// irreversible, so an agent's call to it waits for approval.
// tests/admetos-tool-policy.test.ts fails when a tool the endpoint lists is
// missing here or the manifest names one it does not list.
//
// The route reads it too, so what an Admetos principal sees on tools/list
// (annotations, and the scopes a tool needs) says the same as what the gateway
// was told: destructiveHint only where the effect cannot be undone in Operate,
// openWorldHint only where it leaves the org.

export type ToolEffect = "read" | "write" | "destructive" | "external";

/** Another tool of Operate's, called with arguments pointed at the original call (`/arguments/…`, `/result/…`). */
export type ToolCallTemplate = { tool: string; arguments: Record<string, string> };
type CardinalitySource = number | { argument: string; max?: number };

export type ToolDeclaration = {
  name: string;
  effect: ToolEffect;
  irreversible?: boolean;
  areas?: ("auth" | "billing" | "secrets")[];
  /** The argument that names the one record the call acts on. It takes the record's URN as well as its id. */
  target?: { argument: string };
  /** How many records a call changes, when it can be more than one. */
  cardinality?: { records?: CardinalitySource; recipients?: CardinalitySource };
  /** How a call is taken back (ADR 0032): an inverse tool, `manual`, or `none`. */
  compensation?: "none" | "manual" | ToolCallTemplate;
  /** A read tool that shows the record's state after the call. */
  observe?: ToolCallTemplate;
};

const DECLARED = new Map(
  (manifest.mcp.tools as ToolDeclaration[]).map((d) => [d.name, d]),
);

/** The gateway's assumption for a tool the manifest does not name. */
const UNDECLARED: ToolDeclaration = {
  name: "",
  effect: "destructive",
  irreversible: true,
};

export function toolDeclaration(name: string): ToolDeclaration {
  return DECLARED.get(name) ?? { ...UNDECLARED, name };
}

/** Destructive and external effects always are; a write only when marked. */
export function isIrreversible(d: ToolDeclaration): boolean {
  return (
    d.effect === "destructive" ||
    d.effect === "external" ||
    d.irreversible === true
  );
}

/**
 * `_meta["com.admetos/scopes"]`: the gateway lists a tool only when the
 * exchanged token carries every scope named. A read needs `context:read`;
 * anything that changes something needs `context:write`, which is also what
 * Operate enforces on the call.
 */
export const ADMETOS_SCOPES_META = "com.admetos/scopes";

export function admetosScopesFor(effect: ToolEffect): string[] {
  return effect === "read"
    ? [ADMETOS_AGENT_READ_SCOPE]
    : [ADMETOS_AGENT_WRITE_SCOPE];
}

/**
 * Which kind of record each declared `target` argument names. The gateway
 * keeps a target only when the argument holds a URN of this app, so a tool
 * with a target takes `urn:admetos:operate:<kind>:<id>` as well as the bare
 * id; the route turns the URN back into the id before the tool runs
 * (`targetArguments`). tests/admetos-tool-policy.test.ts fails when a
 * declared target argument is missing here.
 */
export const TARGET_KINDS: Readonly<Record<string, OperateKind>> = {
  taskId: "task",
  projectId: "project",
  pageId: "page",
  questionId: "question",
  decisionId: "decision",
  runId: "run",
  messageId: "comment",
  processId: "process",
  instanceId: "process_instance",
};

/**
 * A tool call's arguments with its target given as a URN read back to the
 * bare id, or null when there is nothing to change. Only a URN of Operate's,
 * of the kind the argument names: anything else is left for the tool to
 * refuse, exactly as it would refuse a wrong id.
 */
export function targetArguments(
  tool: string,
  args: unknown,
): Record<string, unknown> | null {
  const argument = toolDeclaration(tool).target?.argument;
  if (!argument || !args || typeof args !== "object" || Array.isArray(args)) {
    return null;
  }
  const value = (args as Record<string, unknown>)[argument];
  const urn = parseUrn(value);
  if (!urn || urn.app !== ADMETOS_APP_ID || urn.kind !== TARGET_KINDS[argument]) {
    return null;
  }
  return { ...(args as Record<string, unknown>), [argument]: urn.id };
}
