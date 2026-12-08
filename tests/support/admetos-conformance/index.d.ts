// Types for index.js, the vendored Admetos conformance kit (see the header of
// index.js for its source and commit), for the part of it Operate runs:
// the manifest and policy rules (tests/admetos-tool-policy.test.ts) and the
// object and claim event rules (tests/admetos-claims.test.ts). Written
// by hand from the kit's src/index.ts; manifests are `unknown` here because
// the kit's zod contracts are bundled into index.js rather than exported.

export interface AppUnderTest {
  manifest: unknown;
  /** The app's MCP `tools/list` result (or its `tools` array), as its endpoint answers it. */
  mcpTools?: () => Promise<unknown>;
  /** Names of tools that spend money. Each must be declared external, with the billing area. */
  spendingTools?: string[];
  /** Events the app publishes about its records, as it would send them (ADR 0015). */
  objectEvents?: () => Promise<unknown[]>;
  /** One `claim.made` and one `claim.graded` event of each type the app declares (ADR 0030). */
  claimEvents?: () => Promise<unknown[]>;
  notApplicable?: Record<string, string>;
}

export interface CheckResult {
  id: string;
  ok: boolean;
  detail?: string;
  notApplicable?: string;
}

export declare const RULE_IDS: readonly string[];

export declare function runConformance(
  app: AppUnderTest,
  opts?: { issuer?: unknown },
): Promise<{ ok: boolean; results: CheckResult[] }>;

export declare function formatResults(results: readonly CheckResult[]): string;
