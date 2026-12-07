import { ConvexHttpClient } from "convex/browser";
import { api } from "@convex/_generated/api";

// The one Convex call behind Admetos agent tokens, isolated so the gate stays
// testable offline (tests route it into convex-test).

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

export async function registerAgentToken(
  args: AgentTokenRegistration,
): Promise<void> {
  if (!client) {
    const url = process.env.NEXT_PUBLIC_CONVEX_URL;
    if (!url) throw new Error("NEXT_PUBLIC_CONVEX_URL is not configured");
    client = new ConvexHttpClient(url);
  }
  await client.mutation(api.admetosAgents.registerAgentToken, args);
}
