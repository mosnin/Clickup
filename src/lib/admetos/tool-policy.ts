import manifest from "../../../public/.well-known/admetos-app.json";
import {
  ADMETOS_AGENT_READ_SCOPE,
  ADMETOS_AGENT_WRITE_SCOPE,
} from "@convex/_admetos";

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

export type ToolDeclaration = {
  name: string;
  effect: ToolEffect;
  irreversible?: boolean;
  areas?: ("auth" | "billing" | "secrets")[];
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
