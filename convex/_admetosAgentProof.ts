import type { Doc, Id } from "./_generated/dataModel";
import type { Actor } from "./_agentAuth";

// The agent's own proof for the Admetos event bus (Admetos ADR 0019).
//
// When an agent calls Operate with its Admetos agent token, the event its
// write causes can go on the bus as `actortype: agent` instead of `system`,
// provided Operate attaches that same token, unchanged, in the
// `admetos-agent-token` header. The bus verifies it offline and refuses an
// agent actor without it.
//
// The raw token reaches Convex only as the `apiKey` argument of the agentApi
// call (the table keeps its SHA-256). requireAgentByKey notes it here, keyed
// by the mutation's own `ctx.db`, so it lives in memory for that one mutation
// and is gone with it. emitEvent reads it back for an event whose actor is
// that agent and hands it to the scheduled publish, which runs right after
// the mutation commits. Nothing else stores it.

export type AdmetosAgentProof = {
  /** Operate's agent row: the actor the event must name. */
  agentId: Id<"agents">;
  /** Admetos agent id (`agt_…`), the envelope's `actorid`. */
  admetosAgentId: string;
  /** The workspace the agent (and its token's org) belongs to. */
  workspaceId: string;
  token: string;
  expiresAt: number;
};

/**
 * Least lifetime the token must have left for the publish to carry it. The
 * publish is scheduled to run at once; this leaves room for the scheduler
 * and the machine-token fetch. Less than this, the event goes out as
 * `system` with the agent in `data.actor`, as before ADR 0019.
 */
export const AGENT_PROOF_MIN_REMAINING_MS = 60_000;

/**
 * Least lifetime left when the publish action actually sends. The bus allows
 * 30 seconds of clock skew on expiry; Operate does not lean on it.
 */
export const AGENT_PROOF_SEND_MARGIN_MS = 10_000;

const proofs = new WeakMap<object, AdmetosAgentProof>();

/** Called by requireAgentByKey after it accepted an Admetos agent token. */
export function noteAdmetosAgentProof(
  db: object,
  agent: Doc<"agents">,
  token: string,
  tokenRow: Doc<"admetosAgentTokens">,
): void {
  if (!agent.admetosAgentId || agent.parentType !== "workspace") return;
  proofs.set(db, {
    agentId: agent._id,
    admetosAgentId: agent.admetosAgentId,
    workspaceId: agent.parentId,
    token,
    expiresAt: tokenRow.expiresAt,
  });
}

/**
 * The proof to attach for an event, or null to publish as `system`: the
 * event's actor must be the agent that authenticated in this mutation, in
 * the workspace its token was registered for, with time left on the token.
 */
export function admetosAgentProofFor(
  db: object,
  actor: Actor,
  workspaceId: string,
  now: number,
): AdmetosAgentProof | null {
  const proof = proofs.get(db);
  if (!proof) return null;
  if (actor.type !== "agent" || actor.id !== proof.agentId) return null;
  if (proof.workspaceId !== workspaceId) return null;
  if (proof.expiresAt - now < AGENT_PROOF_MIN_REMAINING_MS) return null;
  return proof;
}
