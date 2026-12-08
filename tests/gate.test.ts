import { describe, expect, it } from "vitest";
import { CALL_APPROVAL_STATUSES, awaitingApproval } from "../src/lib/call-approval";
import {
  EVIDENCE_KINDS,
  EVIDENCE_VERIFICATION,
  VERDICTS,
  autoVerdict,
  canVerify,
  canVote,
  decide,
  describeOutstanding,
  gateView,
  legacyTaskGate,
  normalizeGate,
  normalizeGateTemplate,
  type EvidenceRow,
  type GateActor,
  type GateDef,
  type GateFacts,
  type LegacyTaskFields,
} from "../src/lib/gate";

// The gate is the one shape every "must be true before this moves" in Operate
// shares. These tests hold the four rules the file names: an agent claims and
// never verifies; a person never verifies their own claim; source evidence is
// verified only by its source; a waiver never changes a result. And the one
// promise that lets it sit under the existing approval gate: read as a gate,
// a task waits on somebody exactly when `awaitingApproval` says it does.

const alice: GateActor = { type: "user", id: "user_alice", name: "Alice" };
const bob: GateActor = { type: "user", id: "user_bob", name: "Bob" };
const robot: GateActor = { type: "agent", id: "agent_1", name: "Robot" };
const system: GateActor = { type: "system", id: "operate" };
const github: GateActor = { type: "external", id: "github" };

const facts: GateFacts = { checklistDone: null, dependenciesDone: true };

const dod: GateDef = normalizeGate({
  title: "Definition of Done",
  decider: "people",
  criteria: [
    { id: "review", kind: "approvals", min: 1, excludeAuthor: true },
    { id: "ci", kind: "evidence", accepts: ["check_run"] },
    { id: "demo", kind: "evidence", accepts: ["demo"], label: "Demo" },
    { id: "checklist", kind: "checklist" },
    { id: "nice", kind: "evidence", accepts: ["document"], must: false },
  ],
})!;

let seq = 0;
function row(partial: Omit<EvidenceRow, "id" | "at"> & { id?: string; at?: number }): EvidenceRow {
  seq += 1;
  return { id: partial.id ?? `r${seq}`, at: partial.at ?? seq, ...partial };
}

describe("legacyTaskGate parity with awaitingApproval", () => {
  // Every combination of the fields the approval gate and Govern's held-call
  // record have ever used. The gate must say "waiting" exactly when the old
  // predicate does, or the queues, badges and inbox would disagree with the
  // task page the moment one of them reads the new shape.
  const requires = [undefined, false, true];
  const approvedAt = [undefined, 1_000];
  const calls = [undefined, ...CALL_APPROVAL_STATUSES];
  const required = [undefined, 1, 2, 3];
  const approvers = [undefined, [], ["user_a"], ["user_a", "user_b"], ["user_a", "user_b", "user_c"]];
  const approvedBy = [undefined, "user_a"];
  const sources = [undefined, "urn:admetos:govern:call_approval:apr_1", "urn:admetos:podium:action_item:1"];

  it("waits exactly when awaitingApproval does, across the whole matrix", () => {
    let checked = 0;
    for (const r of requires)
      for (const at of approvedAt)
        for (const call of calls)
          for (const n of required)
            for (const ids of approvers)
              for (const by of approvedBy)
                for (const urn of sources) {
                  const task: LegacyTaskFields = {
                    _id: "t1",
                    requiresApproval: r,
                    approvedAt: at,
                    callApproval: call,
                    approvalsRequired: n,
                    approverIds: ids,
                    approvedByClerkId: by,
                    sourceUrn: urn,
                  };
                  const legacy = legacyTaskGate(task);
                  const waiting = legacy
                    ? gateView(legacy.def, legacy.evidence, facts, legacy.decision).waiting
                    : false;
                  expect(waiting, JSON.stringify(task)).toBe(awaitingApproval(task));
                  checked += 1;
                }
    expect(checked).toBe(3 * 2 * 7 * 4 * 5 * 2 * 3);
  });

  it("reads Govern's record as an external decision, and never a local one", () => {
    for (const call of CALL_APPROVAL_STATUSES) {
      const legacy = legacyTaskGate({ _id: "t", requiresApproval: true, callApproval: call })!;
      expect(legacy.def.decider).toBe("external");
      expect(legacy.decision?.byType).toBe("external");
      const ended = call === "denied" || call === "expired";
      expect(legacy.decision?.verdict).toBe(ended ? "stop" : "go");
      // Nobody inside Operate can overturn it.
      const view = gateView(legacy.def, legacy.evidence, facts, legacy.decision);
      expect(decide(view, alice, "go", 1, { note: "x" }).ok).toBe(false);
    }
  });

  it("counts approverIds as votes toward approvalsRequired", () => {
    const legacy = legacyTaskGate({
      _id: "t",
      requiresApproval: true,
      approvalsRequired: 3,
      approverIds: ["user_a", "user_b"],
    })!;
    const view = gateView(legacy.def, legacy.evidence, facts, legacy.decision);
    expect(view.criteria[0]).toMatchObject({ have: 2, need: 3, state: "missing" });
    expect(view.state).toBe("gathering");
    expect(describeOutstanding(view)).toBe("Approval needs: 3 approvals (2 of 3).");
  });
});

describe("the asymmetry", () => {
  it("an agent can never verify evidence, of any kind, its own or anybody's", () => {
    for (const kind of EVIDENCE_KINDS) {
      for (const by of [robot, alice, github, system]) {
        const claim = row({ criterionId: "x", kind, result: "pass", by });
        expect(canVerify(robot, claim).ok).toBe(false);
      }
    }
  });

  it("an agent's verification row never counts, even if one is stored", () => {
    const claim = row({ criterionId: "demo", kind: "demo", result: "pass", by: alice });
    const forged = row({ criterionId: "demo", kind: "demo", result: "pass", by: robot, verifies: claim.id });
    const view = gateView(dod, [claim, forged], facts);
    expect(view.criteria.find((c) => c.id === "demo")?.state).toBe("claimed");
  });

  it("a person never verifies what they claimed", () => {
    const claim = row({ criterionId: "demo", kind: "demo", result: "pass", by: alice });
    expect(canVerify(alice, claim).ok).toBe(false);
    expect(canVerify(bob, claim).ok).toBe(true);
    const self = row({ criterionId: "demo", kind: "demo", result: "pass", by: alice, verifies: claim.id });
    expect(gateView(dod, [claim, self], facts).criteria.find((c) => c.id === "demo")?.state).toBe("claimed");
    const other = row({ criterionId: "demo", kind: "demo", result: "pass", by: bob, verifies: claim.id });
    const view = gateView(dod, [claim, self, other], facts);
    expect(view.criteria.find((c) => c.id === "demo")).toMatchObject({ state: "verified", verifiedBy: bob });
  });

  it("source evidence is verified only by a source", () => {
    for (const kind of EVIDENCE_KINDS.filter((k) => EVIDENCE_VERIFICATION[k] === "source")) {
      const claim = row({ criterionId: "ci", kind, result: "pass", by: robot });
      expect(canVerify(alice, claim).ok).toBe(false);
      expect(canVerify(github, claim).ok).toBe(true);
    }
  });

  it("agents never vote, and four-eyes excludes the author", () => {
    const review = dod.criteria[0];
    expect(canVote(robot, review, {}).ok).toBe(false);
    expect(canVote(alice, review, { authorId: alice.id }).ok).toBe(false);
    expect(canVote(bob, review, { authorId: alice.id }).ok).toBe(true);
    const votes = [
      row({ criterionId: "review", kind: "approval", result: "pass", by: robot }),
      row({ criterionId: "review", kind: "approval", result: "pass", by: alice }),
    ];
    const view = gateView(dod, votes, { ...facts, authorId: alice.id });
    expect(view.criteria[0]).toMatchObject({ have: 0, state: "missing" });
  });
});

describe("gateView", () => {
  function passing(): EvidenceRow[] {
    const ci = row({ criterionId: "ci", kind: "check_run", result: "pass", by: robot });
    const demo = row({ criterionId: "demo", kind: "demo", result: "pass", by: robot });
    return [
      row({ criterionId: "review", kind: "approval", result: "pass", by: bob }),
      ci,
      row({ criterionId: "ci", kind: "check_run", result: "pass", by: github, verifies: ci.id }),
      demo,
      row({ criterionId: "demo", kind: "demo", result: "pass", by: alice, verifies: demo.id }),
    ];
  }

  it("is ready when every must criterion is verified, and optional ones do not hold it", () => {
    const view = gateView(dod, passing(), { ...facts, authorId: alice.id });
    expect(view.state).toBe("ready");
    expect(view.unmet).toEqual([]);
    expect(view.mustTotal).toBe(4);
    expect(view.criteria.find((c) => c.id === "nice")?.state).toBe("missing");
  });

  it("a newer row makes an older claim stale", () => {
    const old = row({ criterionId: "ci", kind: "check_run", result: "pass", by: github });
    const verify = row({ criterionId: "ci", kind: "check_run", result: "pass", by: github, verifies: old.id });
    const push = row({ criterionId: "ci", kind: "pull_request", result: "neutral", by: github, invalidates: old.id });
    const view = gateView(dod, [old, verify, push], facts);
    expect(view.criteria.find((c) => c.id === "ci")?.state).toBe("stale");
  });

  it("a failed verification contests the gate", () => {
    const ci = row({ criterionId: "ci", kind: "check_run", result: "pass", by: robot });
    const red = row({ criterionId: "ci", kind: "check_run", result: "fail", by: github, verifies: ci.id });
    expect(gateView(dod, [ci, red], facts).state).toBe("contested");
  });

  it("reads checklist and blockers from the subject", () => {
    const open = gateView(dod, passing(), { checklistDone: false, dependenciesDone: true, authorId: alice.id });
    expect(open.unmet).toEqual(["checklist"]);
  });
});

describe("deciding", () => {
  it("a waiver never changes a result", () => {
    const evidence = [row({ criterionId: "review", kind: "approval", result: "pass", by: bob })];
    const before = gateView(dod, evidence, facts);
    expect(decide(before, alice, "go", 9).ok).toBe(false);
    const d = decide(before, alice, "go", 9, { note: "Hotfix, CI is down" });
    expect(d.ok).toBe(true);
    if (!d.ok) return;
    expect(d.decision.waived).toEqual(["ci", "demo"]);
    const after = gateView(dod, evidence, facts, d.decision);
    expect(after.verdict).toBe("go");
    for (const c of after.criteria) {
      const was = before.criteria.find((x) => x.id === c.id)!;
      expect({ state: c.state, have: c.have }).toEqual({ state: was.state, have: was.have });
      expect(c.waived).toBe(d.decision.waived!.includes(c.id));
    }
    expect(after.unmet).toEqual(before.unmet);
  });

  it("the system only ever opens a ready automatic gate, and never stops one", () => {
    const auto = { ...dod, decider: "auto" as const, criteria: [dod.criteria[1]] };
    const red = row({ criterionId: "ci", kind: "check_run", result: "fail", by: github });
    const failing = gateView(auto, [red], facts);
    for (const v of VERDICTS) expect(decide(failing, system, v, 1).ok).toBe(false);
    expect(autoVerdict(failing)).toBeNull();
    const ci = row({ criterionId: "ci", kind: "check_run", result: "pass", by: robot });
    const ok = row({ criterionId: "ci", kind: "check_run", result: "pass", by: github, verifies: ci.id });
    const ready = gateView(auto, [ci, ok], facts);
    expect(autoVerdict(ready)).toBe("go");
    for (const v of VERDICTS) expect(decide(ready, system, v, 1).ok).toBe(v === "go");
  });

  it("an agent never decides", () => {
    const view = gateView(dod, [], facts);
    for (const v of VERDICTS) expect(decide(view, robot, v, 1, { note: "please" }).ok).toBe(false);
  });

  it("a person may hold, stop or send back at any time", () => {
    const view = gateView(dod, [], facts);
    for (const v of ["hold", "stop", "rework"] as const) {
      expect(decide(view, alice, v, 1)).toMatchObject({ ok: true, decision: { verdict: v } });
    }
  });
});

describe("normalizeGate refuses rather than repairs", () => {
  const base = { title: "Gate", criteria: [{ id: "a", kind: "checklist" }] };
  it.each([
    ["not an object", 7],
    ["no title", { ...base, title: " " }],
    ["no criteria", { ...base, criteria: [] }],
    ["too many criteria", { ...base, criteria: Array.from({ length: 13 }, (_, i) => ({ id: `c${i}`, kind: "checklist" })) }],
    ["duplicate ids", { ...base, criteria: [{ id: "a", kind: "checklist" }, { id: "a", kind: "dependencies" }] }],
    ["unknown kind", { ...base, criteria: [{ id: "a", kind: "measure" }] }],
    ["bad id", { ...base, criteria: [{ id: "A B", kind: "checklist" }] }],
    ["zero approvals", { ...base, criteria: [{ id: "a", kind: "approvals", min: 0 }] }],
    ["eleven approvals", { ...base, criteria: [{ id: "a", kind: "approvals", min: 11 }] }],
    ["evidence accepting nothing", { ...base, criteria: [{ id: "a", kind: "evidence", accepts: [] }] }],
    ["evidence accepting a vote", { ...base, criteria: [{ id: "a", kind: "evidence", accepts: ["approval"] }] }],
    ["evidence accepting an unknown kind", { ...base, criteria: [{ id: "a", kind: "evidence", accepts: ["vibes"] }] }],
    ["unknown decider", { ...base, decider: "committee" }],
  ])("%s", (_, input) => {
    expect(normalizeGate(input)).toBeNull();
  });

  it("drops unknown keys and fills labels", () => {
    expect(normalizeGate({ ...base, script: "rm -rf" })).toEqual({
      title: "Gate",
      decider: "people",
      criteria: [{ id: "a", kind: "checklist", must: true, label: "Checklist done" }],
    });
  });

  it("nobody inside Operate writes a gate only another app can open", () => {
    expect(normalizeGate({ ...base, decider: "external" })).not.toBeNull();
    expect(normalizeGateTemplate({ ...base, decider: "external" })).toBeNull();
  });
});
