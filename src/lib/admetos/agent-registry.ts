import { ConvexHttpClient } from "convex/browser";
import { api } from "@convex/_generated/api";

// The Convex calls behind Admetos agent and person tokens, isolated so the
// gate stays testable offline (tests route them into convex-test).

let client: ConvexHttpClient | null = null;

export type AgentTokenRegistration = {
  secret: string;
  tokenHash: string;
  expiresAt: number;
  orgId: string;
  agentId: string;
  agentName: string;
  scopes: string[];
};

export type PersonTokenRegistration = {
  secret: string;
  tokenHash: string;
  expiresAt: number;
  orgId: string;
  subject: string;
  scopes: string[];
  membershipVersion?: number;
};

function convex(): ConvexHttpClient {
  if (!client) {
    const url = process.env.NEXT_PUBLIC_CONVEX_URL;
    if (!url) throw new Error("NEXT_PUBLIC_CONVEX_URL is not configured");
    client = new ConvexHttpClient(url);
  }
  return client;
}

export async function registerAgentToken(
  args: AgentTokenRegistration,
): Promise<void> {
  await convex().mutation(api.admetosAgents.registerAgentToken, args);
}

export async function registerPersonToken(
  args: PersonTokenRegistration,
): Promise<void> {
  await convex().mutation(api.admetosPeople.registerPersonToken, args);
}
