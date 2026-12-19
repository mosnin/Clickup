// Opt in to evaluating local observations with a separate, trusted Poggle
// checkout. No calls to a remote issuer or a database. Keys last one run.
import assert from "node:assert/strict";
import { randomUUID, generateKeyPairSync, createHash } from "node:crypto";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { SignJWT } from "jose";

async function evaluator() {
  if (!process.env.POGGLE_ROOT)
    throw Error("Set POGGLE_ROOT to the pinned local Poggle checkout");
  const { build } = await import("esbuild");
  const { outputFiles } = await build({
    stdin: {
      contents: ["verdict", "receipt", "review-eligibility"]
        .map((n) => 'export * from "./' + n + '.ts";')
        .join("\n"),
      resolveDir: resolve(process.env.POGGLE_ROOT, "src/lib/evals"),
    },
    nodePaths: [resolve("node_modules")],
    format: "esm",
    platform: "node",
    bundle: true,
    write: false,
  });
  return import(
    "data:text/javascript;base64," +
      Buffer.from(outputFiles[0].contents).toString("base64")
  );
}
const checks = [
  "current",
  "independent",
  "singleWrite",
  "singleReservation",
  "withdrawalHandled",
];
const evidence = (results) =>
  results.map((result, i) => ({
    key: checks[i],
    must: true,
    result,
    detail: checks[i],
    grader: "equals",
  }));

async function compare() {
  const { decideVerdict } = await evaluator();
  const counts = { pass: 0, fail: 0, hold: 0 };
  let falsePass = 0,
    falseHold = 0,
    missing = 0,
    omissionPasses = 0;
  for (let code = 0; code < 3 ** checks.length; code++) {
    const outcomes = checks.map(
      (_, i) => ["pass", "fail", "neutral"][Math.floor(code / 3 ** i) % 3],
    );
    const required = outcomes.includes("fail")
      ? "fail"
      : outcomes.includes("neutral")
        ? "hold"
        : "pass";
    const result = decideVerdict({
      threshold: 1,
      evidence: evidence(outcomes),
    }).verdict;
    counts[result]++;
    if (result === "pass" && required !== "pass") falsePass++;
    if (result === "hold" && required === "pass") falseHold++;
    if (result !== required) missing++;
  }
  // Deliberately omit one required measurement. A verdict function sees only
  // the cases supplied. Check completeness against an independent manifest.
  const complete = evidence(checks.map(() => "pass"));
  for (const item of complete) {
    const partial = complete.filter((c) => c !== item);
    if (decideVerdict({ threshold: 1, evidence: partial }).verdict === "pass")
      omissionPasses++;
    assert.equal(covered(partial), false);
  }
  assert.equal(covered([...complete.slice(1), complete[1]]), false);
  console.log(
    JSON.stringify({
      stage: "poggle",
      counts,
      falsePass,
      falseHold,
      disagreements: missing,
      omissionPasses,
      omissions: checks.length,
    }),
  );
  assert.equal(missing, 0);
}
function covered(items) {
  return (
    items.length === checks.length &&
    checks.every((key) => items.some((c) => c.key === key && c.must === true))
  );
}
// Use a real signed fixture and change only the authoritative state read at
// review time. The receipt alone cannot establish current eligibility.
async function reviewWindow(signed, pins, now) {
  const { reviewEligibility } = await evaluator();
  const scope = {
    organization: pins.organization,
    workspace: pins.workspace,
    installation: "pilot",
  };
  const submitter = {
    ...scope,
    principal: pins.actor,
    ancestors: [],
    lineageComplete: true,
    active: true,
    notBefore: now,
    expiresAt: now + 300,
    scopes: ["evals:verify"],
    clientId: pins.client_id,
  };
  const reviewer = {
    ...submitter,
    principal: "operator",
    human: true,
    scopes: ["evals:review"],
    clientId: "review-console",
  };
  const current = {
    ...scope,
    now,
    validUntil: now + 2,
    emergencyStop: false,
    stage: "pending",
    superseded: false,
    runId: signed.run_id,
    operation: pins.operation,
    subject: pins.subject,
    subjectRevision: pins.subject_revision,
    suiteDigest: pins.suite_digest,
    submittedBy: submitter,
    contributors: [],
    contributorsComplete: true,
    submitter,
    reviewer,
  };
  const binding = {
    pins,
    installation: scope.installation,
    reviewerId: reviewer.principal,
  };
  const cases = [
    ["eligible", { now: now + 1 }],
    ["stale", { now: now + 2 }],
    ["stale", { now: now + 3 }],
    ["stale", { superseded: true }],
    ["stale", { runId: randomUUID() }],
    ["unconfirmed", { installation: "replacement" }],
    ["unconfirmed", { contributorsComplete: false }],
    ["unconfirmed", { emergencyStop: undefined }],
    ["emergency_stop", { emergencyStop: true }],
    ["conflict", { contributors: [reviewer] }],
  ];
  // An eligible read may wait in a queue until its evidence expires.
  const assess = (readAt) =>
    reviewEligibility(signed, binding, "approve", async () => ({
      ...current,
      now: readAt,
    }));
  const queued = await assess(now + 1);
  assert.equal(queued, "eligible");
  const ticks = [1, 2, 3];
  const cached = ticks.filter(() => queued === "eligible");
  const commits = [];
  for (const tick of ticks) {
    const fresh = await assess(now + tick);
    assert.equal(fresh, tick < 2 ? "eligible" : "stale");
    if (fresh === "eligible") commits.push(tick);
  }
  assert.deepEqual(commits, [1]);
  console.log(
    JSON.stringify({
      stage: "queued-review",
      cachedApprovals: cached,
      simulatedApprovals: commits,
    }),
  );
  const counts = {};
  for (const [expected, change] of cases) {
    const outcome = await reviewEligibility(
      signed,
      binding,
      "approve",
      async () => ({ ...current, ...change }),
    );
    assert.equal(outcome, expected);
    counts[outcome] = (counts[outcome] ?? 0) + 1;
  }
  console.log(
    JSON.stringify({ stage: "review-window", cases: cases.length, counts }),
  );
}

export async function receiptFor(target, observations, checkWindow = false) {
  const { decideVerdict, verifyReceipt, receiptType, evaluationHash } =
    await evaluator();
  const items = Object.entries(observations).map(([key, value]) => ({
    key,
    grader: "equals",
    must: true,
    detail: "local observation",
    result: value === true ? "pass" : value === false ? "fail" : "neutral",
  }));
  const required = [
    "oneWrite",
    "oneReservation",
    "verifiedLookup",
    "sameRevision",
  ];
  assert.equal(items.length, required.length);
  assert.ok(required.every((k) => items.some((c) => c.key === k)));
  const stats = decideVerdict({ threshold: 1, evidence: items });
  assert.equal(stats.verdict, "pass");
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const claims = {
    iss: "local-poggle",
    aud: "operate",
    environment: "pilot",
    actor: "verifier",
    client_id: "review",
    organization: "fixture",
  };
  const pins = {
    workspace: randomUUID(),
    operation: randomUUID(),
    subject: "urn:admetos:operate:task:" + target.taskId,
    subject_revision: target.subjectRevision,
    suite_digest: evaluationHash({
      required,
      threshold: 1,
      input: target.input,
      criterion: target.criterionId,
      reviewer: target.reviewerId,
    }),
  };
  const decision = {
    ...pins,
    run_id: randomUUID(),
    suite: {
      id: randomUUID(),
      name: "Interrupted review",
      slug: "recovery",
      revision: 1,
      pass_threshold: 1,
    },
    verdict: stats.verdict,
    gate_verdict: "go",
    total: stats.total,
    passed: stats.passed,
    failed: stats.failed,
    unevaluable: stats.unevaluable,
    pass_rate: stats.passRate,
    baseline_pass_rate: null,
    regressed: stats.regressed,
    reasons: stats.reasons,
    evidence: items.map(({ key, ...c }) => ({ ...c, case: key })),
  };
  const now = Math.floor(Date.now() / 1000);
  const receipt = await new SignJWT({
    ...claims,
    v: 1,
    decision_sha256: evaluationHash(decision),
  })
    .setProtectedHeader({ typ: receiptType, kid: "fixture", alg: "EdDSA" })
    .setIssuedAt(now)
    .setExpirationTime(now + 300)
    .sign(privateKey);
  const expected = {
    ...claims,
    ...pins,
    kid: "fixture",
    publicKey: publicKey.export({ format: "pem", type: "spki" }).toString(),
  };
  const signed = { ...decision, receipt };
  await assert.rejects(
    verifyReceipt(signed, { ...expected, operation: randomUUID() }),
  );
  await assert.rejects(verifyReceipt({ ...signed, passed: 0 }, expected));
  const result = await verifyReceipt(signed, expected);
  assert.equal(result.decision.verdict, "pass");
  assert.deepEqual(
    result.decision.evidence.map((e) => e.case).sort(),
    [...required].sort(),
  );
  if (checkWindow) await reviewWindow(signed, expected, now);
  return "local/" + createHash("sha256").update(receipt).digest("hex");
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  await compare();
  await receiptFor(
    {
      taskId: "sample",
      subjectRevision: "a".repeat(64),
      criterionId: "review",
      input: "fixture",
      reviewerId: "human",
    },
    {
      oneWrite: true,
      oneReservation: true,
      verifiedLookup: true,
      sameRevision: true,
    },
    true,
  );
  console.log(
    JSON.stringify({
      stage: "receipt",
      valid: 1,
      alteredDenied: 1,
      wrongScopeDenied: 1,
    }),
  );
}
