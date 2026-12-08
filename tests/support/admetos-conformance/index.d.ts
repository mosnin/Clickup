// Types for index.js, the vendored Admetos conformance kit (see the header of
// index.js for its source and commit), for the part of it Operate runs:
// the manifest, policy and client rules (tests/admetos-tool-policy.test.ts) and the
// object and claim event rules (tests/admetos-claims.test.ts). Written
// by hand from the kit's src/index.ts; manifests are `unknown` here because
// the kit's zod contracts are bundled into index.js rather than exported.

export interface AppUnderTest {
  manifest: unknown;
  /** The app's MCP `tools/list` result (or its `tools` array), as its endpoint answers it. */
  mcpTools?: () => Promise<unknown>;
  /** Names of tools that spend money. Each must be declared external, with the billing area. */
  spendingTools?: string[];
  /** The app's own MCP endpoint, for the client profile rules (ADR 0058, kit 0.7.0). */
  mcpEndpoint?: McpEndpoint;
  /** Events the app publishes about its records, as it would send them (ADR 0015). */
  objectEvents?: () => Promise<unknown[]>;
  /** One `claim.made` and one `claim.graded` event of each type the app declares (ADR 0030). */
  claimEvents?: () => Promise<unknown[]>;
  linkedPersonClaimEvents?: (subject: string) => Promise<unknown[]>;
  notApplicable?: Record<string, string>;
}

export interface CheckResult {
  id: string;
  ok: boolean;
  detail?: string;
  notApplicable?: string;
}

export declare const RULE_IDS: readonly string[];
export declare const LINKED_SUBJECT: string;

/** How one AI client connects (ADR 0058). */
export interface McpClientProfile {
  id: string;
  name: string;
  auth: "oauth" | "bearer";
  redirectUri?: string;
  origin?: string;
  protocolVersion: string;
  modern?: boolean;
  registration?: "dynamic" | "metadata-document";
  issuerIdentification?: boolean;
  pastedHeader?: "authorization";
  source: string;
}

/** An MCP endpoint in process, for the client profile rules. */
export interface McpEndpoint {
  url: string;
  fetch(req: Request): Promise<Response>;
  token(profile: McpClientProfile): Promise<string>;
  call?: { name: string; arguments?: Record<string, unknown> };
  authorizationServer?: boolean;
}

export declare const CLIENT_TOOL_RULES: readonly string[];
export declare const CLIENT_PROFILE_RULES: readonly string[];

export declare function runConformance(
  app: AppUnderTest,
  opts?: { issuer?: unknown },
): Promise<{ ok: boolean; results: CheckResult[] }>;

export declare function formatResults(results: readonly CheckResult[]): string;
