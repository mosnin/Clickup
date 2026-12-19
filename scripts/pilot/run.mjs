import { isolated, random } from "./isolated.mjs";
import assert from "node:assert/strict";

async function fixture(client, prefix) {
  const db = client(),
    owner = client(prefix + "owner"),
    reviewer = client(prefix + "reviewer");
  const keys = [random(), random(), random()].map((x) => "cua_" + x);
  const [apiKey, worker] = keys,
    org = "org_" + prefix;
  const scope = await db.mutation("pilotSeed:seed", { prefix, org, keys });
  async function plan(label, skills = ["verify"]) {
    const manifest = await db.mutation("agentApi:createExecutionPlan", {
      apiKey,
      spaceId: scope.spaceId,
      name: label,
      sourceContext: "Review the exact change and record one receipt.",
      objective: "Verify a candidate",
      successCriteria: ["Review the pinned input"],
      assumptions: [],
      openQuestions: [],
      idempotencyKey: "plan-" + label,
      phases: [{ ref: "build", name: "Build" }],
      projects: [
        {
          ref: "changes",
          name: label,
          phaseRef: "build",
          tasks: skills.map((skill, i) => ({
            ref: "item" + i,
            title: "Review " + i,
            requiredCapabilities: [skill],
          })),
        },
      ],
    });
    const { planId } = manifest;
    await owner.mutation("executionPlans:review", {
      planId,
      decision: "approved",
      note: "Check only the disposable fixture.",
    });
    const preview = () =>
      db.query("agentApi:getExecutionReadiness", { apiKey, planId });
    const dispatch = () =>
      client().mutation("agentApi:dispatchExecutionWave", {
        apiKey,
        planId,
        idempotencyKey: "wave-" + label,
      });
    return {
      planId,
      preview,
      dispatch,
      taskId: manifest.tasks[0].taskId,
      second: manifest.tasks[1]?.taskId,
    };
  }
  return {
    ...scope,
    org,
    db,
    owner,
    reviewer,
    plan,
    worker,
    otherWorker: keys[2],
    apiKey,
    prefix,
  };
}
async function race(client) {
  const f = await fixture(client, "race");
  const a = await f.plan("first"),
    b = await f.plan("second");
  const args = { planId: a.planId };
  const direct = await f.reviewer.query("executionDispatch:readiness", args);
  assert.deepEqual(direct.allocation, (await a.preview()).allocation);
  assert.equal(direct.allocation.matched, 1);
  for (const path of [
    "executionDispatch:readiness",
    "executionDispatch:control",
  ]) {
    await assert.rejects(client("raceinvitee").query(path, args), /Forbidden/);
    await f.db.mutation("pilotSeed:restrict", {
      spaceId: f.spaceId,
      enabled: true,
    });
    await assert.rejects(f.reviewer.query(path, args), /Forbidden/);
    await f.owner.query(path, args);
    await f.db.mutation("pilotSeed:restrict", {
      spaceId: f.spaceId,
      enabled: false,
    });
  }
  await f.db.mutation("pilotSeed:remove", {
    user: "racereviewer",
    workspaceId: f.workspaceId,
  });
  await assert.rejects(
    f.reviewer.query("executionDispatch:readiness", args),
    /Forbidden/,
  );
  const other = await fixture(client, "other");
  await assert.rejects(
    other.owner.query("executionDispatch:readiness", args),
    /Forbidden/,
  );
  await assert.rejects(
    other.db.query("agentApi:getExecutionReadiness", {
      apiKey: other.apiKey,
      ...args,
    }),
    /workspace/,
  );
  const candidates = await Promise.all([a.preview(), b.preview()]);
  assert.deepEqual(
    candidates.map((x) => x.recommendations.length),
    [1, 1],
  );
  const race = await Promise.allSettled([a.dispatch(), b.dispatch()]);
  assert.equal(race.filter((r) => r.status === "fulfilled").length, 1);
  assert.match(
    String(race.find((r) => r.status === "rejected").reason),
    /capacity_exhausted/,
  );
  const count = (await f.db.query("pilotSeed:facts")).attempts.length;
  assert.equal(count, 1);
  console.log(
    JSON.stringify({
      stage: "contention",
      clients: 2,
      candidates: 2,
      assignments: count,
      pendingInvite: "denied",
      privateMember: "denied",
      removed: "denied",
      otherWorkspace: "denied",
    }),
  );
}
import { review } from "./review.mjs";
await isolated(async (env) => {
  const cancel = process.argv.includes("--cancel-before-send");
  if (!cancel) await race(env.client);
  await review(env, fixture, cancel);
});
