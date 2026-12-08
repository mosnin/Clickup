import type { MutationCtx } from "./_generated/server";
import type { Id } from "./_generated/dataModel";
import { correctionClaim, type CorrectionKind } from "./_admetosClaims";
import { emitEvent } from "./events";

// Publishing a person's correction of an Admetos agent's work (ADR 0056;
// the claim itself is built in _admetosClaims.ts). The caller stamps the
// record's first correction and calls this only then, so each correction is
// one event; this decides whether it is one Admetos hears about: only an
// agent Admetos knows (`admetosAgentId`), only within the window, and only
// in a workspace (emitEvent publishes nothing for a personal space).

export async function publishCorrection(
  ctx: MutationCtx,
  c: {
    kind: CorrectionKind;
    work: { kind: "decision" | "task"; id: string };
    agentId: string;
    workAt: number;
    at: number;
    /** The person, by their identity subject (the Admetos `sub` when they signed in with Admetos). */
    by: string;
    scopeType: "user" | "workspace";
    scopeId: string;
    entityType: "project" | "task";
    entityId: string;
    listId?: Id<"lists">;
  },
): Promise<boolean> {
  const agentId = ctx.db.normalizeId("agents", c.agentId);
  const agent = agentId ? await ctx.db.get(agentId) : null;
  const govern = agent?.admetosAgentId;
  if (!govern) return false;
  const built = correctionClaim({ kind: c.kind, work: c.work, agent: govern, workAt: c.workAt, at: c.at, by: c.by });
  if (!built) return false;
  await emitEvent(ctx, {
    scopeType: c.scopeType,
    scopeId: c.scopeId,
    type: "claim.graded",
    actor: { type: "system", id: "system", name: "operate" },
    entityType: c.entityType,
    entityId: c.entityId,
    // Nothing typed: the generated statement.
    entityTitle: built.claim.statement,
    ...(c.listId ? { listId: c.listId } : {}),
    payload: { work: c.work, claim: built.claim, verdict: built.verdict },
  });
  return true;
}
