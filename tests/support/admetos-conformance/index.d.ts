// Types for index.js, the vendored Admetos conformance kit (see the header of
// index.js for its source and commit), for the part of it Operate runs:
// the manifest, policy and client rules (tests/admetos-tool-policy.test.ts) and the
// object and claim event rules (tests/admetos-claims.test.ts), and the
// delivery rules with their outbox transitions (tests/admetos-delivery.test.ts). Written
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

/** A fake Admetos platform's outbound side, as the delivery rules hand it to the publisher. */
export interface FakePlatform {
  fetch: typeof fetch;
  eventsUrl: string;
  issuer: string;
}

/** The product's publisher on empty storage (ADR 0060). */
export interface PublisherUnderTest {
  change(platform: FakePlatform): Promise<void>;
  recover(platform: FakePlatform, now: number): Promise<void>;
  deadLetters(): Promise<unknown[]>;
  redrive(eventId: string, now: number): Promise<void>;
}

export interface DeliveryUnderTest {
  app: string;
  issuer?: string;
  eventsUrl?: string;
  fresh(): PublisherUnderTest | Promise<PublisherUnderTest>;
  now?: number;
  notApplicable?: Record<string, string>;
}

export declare const DELIVERY_RULES: readonly string[];
export declare function checkDelivery(t: DeliveryUnderTest): Promise<CheckResult[]>;

export type PublishVerdict = "published" | "retry" | "dead";
export interface DeliveryPolicy {
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
  leaseMs: number;
  callTimeoutMs: number;
}
export interface DeliveryState {
  status: "pending" | "sent" | "dead";
  attempts: number;
  nextAttemptAt: number;
  claimId?: string;
  lastError?: string;
  sentAt?: number;
  deadAt?: number;
  redrivenAt?: number;
}
export declare const DEFAULT_DELIVERY_POLICY: Readonly<DeliveryPolicy>;
export declare function publishVerdict(status: number | null, body?: unknown): PublishVerdict;
export declare function retryDelayMs(attempts: number, policy?: DeliveryPolicy): number;
export declare function newDelivery(now: number): DeliveryState;
export declare function claimDelivery(row: DeliveryState, now: number, claimId: string, policy?: DeliveryPolicy): DeliveryState | null;
export declare function settleDelivery(
  row: DeliveryState,
  claimId: string | undefined,
  verdict: PublishVerdict,
  now: number,
  error?: string,
  policy?: DeliveryPolicy,
): DeliveryState | null;
export declare function redriveDelivery(row: DeliveryState, now: number): DeliveryState | null;
