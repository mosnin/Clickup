import { describe, expect, it } from "vitest";
import {
  DEFAULT_LEVEL,
  HORIZON_RANGE,
  LEVEL_HORIZONS,
  LEVEL_OF_KIND,
  PLAN_LEVELS,
  VSM_SYSTEMS,
  above,
  acceptRefusal,
  authorityAt,
  canServe,
  checkHorizon,
  defaultHorizon,
  describeCascade,
  horizonsFor,
  levelOf,
  levelOfKind,
  mayAccept,
  normalizeLevel,
  readCascade,
  type GradedVerdict,
  type LevelActor,
} from "../src/lib/plan-level";
import { planView } from "../src/lib/plan";

const DAY = 86_400_000;

describe("the vocabulary", () => {
  it("uses Pipes' three names, top first", () => {
    expect(PLAN_LEVELS).toEqual(["strategic", "tactical", "operational"]);
    expect(VSM_SYSTEMS).toEqual({ strategic: [5, 4], tactical: [3], operational: [1] });
  });

  it("reads an unknown or missing level as the default", () => {
    expect(normalizeLevel("visionary")).toBeNull();
    expect(levelOf(undefined)).toBe(DEFAULT_LEVEL);
    expect(levelOf("strategic")).toBe("strategic");
  });

  it("knows what each kind of record already is", () => {
    expect(levelOfKind("goal")).toBe("strategic");
    expect(levelOfKind("sprint")).toBe("tactical");
    expect(levelOfKind("roadmap_phase")).toBe("tactical");
    expect(levelOfKind("milestone")).toBe("tactical");
    expect(levelOfKind("task")).toBe("operational");
    expect(levelOfKind("run")).toBe("operational");
    expect(levelOfKind("comment")).toBeNull();
    for (const level of Object.values(LEVEL_OF_KIND)) {
      expect(PLAN_LEVELS).toContain(level);
    }
  });
});

describe("the cascade", () => {
  it("serves exactly one level up", () => {
    expect(above("operational")).toBe("tactical");
    expect(above("tactical")).toBe("strategic");
    expect(above("strategic")).toBeNull();
    expect(canServe("operational", "tactical")).toBe(true);
    expect(canServe("tactical", "strategic")).toBe(true);
    // Skipping tactics hides the "how" a cascade exists to show.
    expect(canServe("operational", "strategic")).toBe(false);
    expect(canServe("tactical", "tactical")).toBe(false);
    expect(canServe("strategic", "operational")).toBe(false);
  });
});

describe("who settles what", () => {
  const agent: LevelActor = { type: "agent" };
  const member: LevelActor = { type: "user", governs: false };
  const admin: LevelActor = { type: "user", governs: true };
  const system: LevelActor = { type: "system" };

  it("an agent settles only operational questions", () => {
    expect(authorityAt(agent, "operational")).toBe("settle");
    expect(authorityAt(agent, "tactical")).toBe("propose");
    expect(authorityAt(agent, "strategic")).toBe("propose");
  });

  it("a member settles tactics and proposes strategy", () => {
    expect(authorityAt(member, "operational")).toBe("settle");
    expect(authorityAt(member, "tactical")).toBe("settle");
    expect(authorityAt(member, "strategic")).toBe("propose");
    expect(authorityAt(admin, "strategic")).toBe("settle");
    expect(authorityAt(system, "strategic")).toBe("settle");
  });

  it("an agent never accepts, at any level", () => {
    for (const level of PLAN_LEVELS) {
      expect(mayAccept(agent, level)).toBe(false);
      expect(mayAccept(system, level)).toBe(false);
      expect(mayAccept(admin, level)).toBe(true);
    }
    expect(mayAccept(member, "strategic")).toBe(false);
    expect(mayAccept(member, "tactical")).toBe(true);
    expect(acceptRefusal("strategic")).toMatch(/owner or admin/);
  });

  it("whoever settles a level may also accept a proposal at it", () => {
    for (const actor of [member, admin]) {
      for (const level of PLAN_LEVELS) {
        expect(mayAccept(actor, level)).toBe(authorityAt(actor, level) === "settle");
      }
    }
  });
});

describe("how far a claim reaches", () => {
  it("offers only the horizons inside each level's range, strategy furthest", () => {
    expect(horizonsFor("operational").map((h) => h.days)).toEqual([7, 14, 30]);
    expect(horizonsFor("tactical").map((h) => h.days)).toEqual([14, 30, 90]);
    expect(horizonsFor("strategic").map((h) => h.days)).toEqual([90, 182, 365]);
    for (const level of PLAN_LEVELS) {
      expect(horizonsFor(level).map((h) => h.days)).toContain(defaultHorizon(level));
    }
    expect(Math.min(...horizonsFor("strategic").map((h) => h.days))).toBeGreaterThan(
      Math.max(...horizonsFor("operational").map((h) => h.days)),
    );
  });

  it("accepts every offered horizon and refuses one outside the range", () => {
    const now = 1_000_000_000_000;
    for (const level of PLAN_LEVELS) {
      for (const h of horizonsFor(level)) {
        expect(checkHorizon(level, now, now + h.days * DAY).ok).toBe(true);
      }
    }
    const short = checkHorizon("strategic", now, now + 14 * DAY);
    expect(short.ok).toBe(false);
    if (!short.ok) expect(short.reason).toMatch(/at least 90 days/);
    const long = checkHorizon("operational", now, now + 365 * DAY);
    expect(long.ok).toBe(false);
  });

  it("keeps every range inside the horizons it can offer", () => {
    for (const level of PLAN_LEVELS) {
      const { min, max } = HORIZON_RANGE[level];
      expect(LEVEL_HORIZONS.some((h) => h.days === min)).toBe(true);
      expect(LEVEL_HORIZONS.some((h) => h.days === max)).toBe(true);
    }
  });
});

describe("grading a level against the one above", () => {
  it("separates a wrong bet from failed execution", () => {
    const met: GradedVerdict = "met";
    const missed: GradedVerdict = "missed";
    expect(readCascade(met, [missed]).reading).toBe("held");
    expect(readCascade("pending", [met]).reading).toBe("pending");
    expect(readCascade("unevaluable", [met]).reading).toBe("pending");
    expect(readCascade(missed, []).reading).toBe("unserved");
    expect(readCascade(missed, ["pending", "unevaluable"]).reading).toBe("unserved");
    expect(readCascade(missed, [met, met, missed])).toEqual({
      reading: "bet",
      met: 2,
      graded: 3,
    });
    expect(readCascade(missed, [met, missed]).reading).toBe("execution");
    expect(readCascade(missed, [missed, missed]).reading).toBe("execution");
  });

  it("states it flatly, and says nothing when the claim held", () => {
    expect(describeCascade(readCascade("missed", ["met", "met", "missed"]))).toBe(
      "Missed, though 2 of 3 claims under it held. The bet, not the work.",
    );
    expect(describeCascade(readCascade("met", ["met"]))).toBeNull();
    for (const r of ["bet", "execution", "unserved"] as const) {
      expect(describeCascade({ reading: r, met: 1, graded: 2 })).not.toMatch(/[—–]/);
    }
  });
});

describe("the plan reads levels", () => {
  const q = (id: string, level?: string) => ({
    id,
    kind: "question",
    body: id,
    authorType: "user",
    authorId: "u",
    authorName: "U",
    createdAt: 1,
    level,
  });

  it("names levels only when the plan holds more than one", () => {
    expect(planView([q("a"), q("b", "operational")]).levels).toEqual(["operational"]);
    expect(planView([q("a", "operational"), q("b", "strategic"), q("c", "tactical")]).levels).toEqual([
      "strategic",
      "tactical",
      "operational",
    ]);
  });

  it("keeps an unchosen level unset, so old plans keep their horizons", () => {
    const view = planView([q("a"), q("b", "strategic"), q("c", "nonsense")]);
    const byId = new Map(view.questions.map((x) => [x.node.id, x.node.level]));
    expect(byId.get("a")).toBeNull();
    expect(byId.get("b")).toBe("strategic");
    expect(byId.get("c")).toBeNull();
  });
});
