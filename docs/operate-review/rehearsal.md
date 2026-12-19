# Interrupted review and allocation rehearsal

19 December 2026 · Operate 022 through 026 with the first comparison from 028

An operator should be able to restore a disputed review without sending a second paid action. A planner should be able to explain when a different assignment covers more work. These are independent decisions. Neither authorizes an external action.

## Reproduce locally

Use Node 24, the package lock, and a trusted local Convex backend. The recorded run used Node 24.24.0, Convex 1.42.3 and backend precompiled-2026-12-17-eff3605. The optional Poggle run used the separate markdown checkout at 74d2aa98101f5ee8aec1bb9ca64c2223f6449c01. Keep its source outside this repository. Supply paths to those local checkouts only.

```sh
npm ci --ignore-scripts
npm run icons
node scripts/pilot/compare.mjs
export OPERATE_LOCAL_BINARY=/path/to/convex-local-backend
export POGGLE_ROOT=/path/to/markdown
node scripts/pilot/poggle.mjs
node scripts/pilot/run.mjs
node_modules/.bin/vitest run tests/allocation.test.ts tests/review-coverage.test.ts tests/execution-dispatch.test.ts tests/providers.test.ts tests/operations-desk.test.ts
```

The optional evaluator uses esbuild from the locked toolchain. Without POGGLE_ROOT, run.mjs reports fixture evidence. That run cannot count as Poggle verification. No hosted services, deployment tokens, live payment instruments or real people are required.

The harness creates a disposable directory, generates temporary identities and starts Convex on loopback. It uses the full schema and loads the modules used by the rehearsal. The local copy omits external identity setup, cron jobs and Node actions. Mail, realtime notifications and indexing use inert handlers. Only the disposable copy has the seed functions. Real access checks, mutations, HTTP signature validation, persistence and recovery run against synthetic data. This is not a test of a live identity provider or notification delivery.

## What a pass means

1. Two independent clients preview a single free slot. Both see it. Exactly one dispatch wins. A removed member and an owner and agent from another workspace lose access. An agent restricted to specific lists cannot inspect the entire plan.
2. One signed visit, a repeated visit under a second delivery ID and a conflicting revision produce exactly one responsibility. The same decision under two deliveries produces one authorization. Replay identity and business identity are distinct.
3. One sender process writes to a local HTTP receiver backed by SQLite. The receiver commits and drops the connection. Operate records uncertainty. Restart both stores. A repeat of begin must not authorize a second send. A fresh process retrieves the stored receipt. A wrong sequence cannot settle it. A repeated confirmation is inert.
4. The receiver records one write, the budget ledger holds 800 of 1500 synthetic USD minor units, and the inspector agrees. The optional evaluator signs a four case decision over the observed facts and verifies the scope and evidence locally. A second human identity still has to review the criterion. The owner accepts and records the observed result.
5. Withdrawal disputes verification and makes acceptance stale. A reviewer cannot reopen the criterion as owner. A stale form cannot overwrite the new revision. Old evidence fails. A new decision, fresh review and renewed acceptance restore revision 2. The other criterion retains its original subject and pass. Recheck the ledgers.

There is one deliberate interruption point in the integrated test. The receiver stub commits a record, not a charge. The grant, provider delivery, customer identities and upstream adapters are local fixtures. An independent operator trial, installation key rotation, cancellation before sending, a prolonged partition, receiver authentication and external billing reconciliation remain separate release gates.

## Adapter contract

POST /admetos/operate/review is an opt in Convex HTTP endpoint. No public app rewrite, provider installation or remote environment changes are included. Without OPERATE_REVIEW_BINDINGS the route returns 404. In an isolated setup this variable is a JSON list of unique key IDs with distinct per installation secrets and pinned provider, workspaceId, spaceId, org, epoch, remoteScope, installation and revision. Poggle also pins reviewerId and requiredChecks. Rotate the binding when the installation generation or its evidence policy changes. Never commit keys.

Send application/json with exactly version 1, keyId, delivery, revision and payload. Sign the raw bytes with the existing Admetos timestamp protocol. The handler derives scope from configuration and lets the internal mutation recheck current authorization. Only pipes can attach, govern can record a decision and poggle can attest to evidence. The endpoint accepts no task execution instructions. Positive evidence must include exactly one passing result per required key in payload.checks. A failure or withdrawal must omit that field. Keep required checks independent of supplied observations.

Success and idempotent replay return 204. Malformed input, authentication failure, wrong scope, conflict, size and coverage errors are terminal for that payload. Reconcile a conflict before resubmitting. Missing required checks return 422. An unavailable service returns 503. Preserve the delivery ID across bounded retries. A receipt from the external provider still needs upstream verification and a trusted mapping to this narrow adapter. An authenticated adapter assertion alone cannot prove the upstream source.

## Repeatable findings

* The 3 worker study ran 512 graphs in six orders. Ordered selection missed 570 optima. Scarcity first missed 90. Matching missed 0.
* The 4 worker study ran 65,536 distinct ordered graphs once. Ordered selection missed 21,857 optima. Scarcity first missed 5,938. Matching missed 0. An independent permutation oracle scored every graph. A separate enumeration covers 256 multi slot cases.
* The comparison consumes existing eligible pairs and policy capacity. A clipped daily window or missing task suppresses the comparison. It cannot edit the dispatch token or assign a task. Its objective is maximum unit task count. Deadline feasibility, reviewer independence, cost optimization and protected work need separate constraints.
* Poggle agreed on 243 complete five case vectors. One passed, 31 held, 211 failed. When exactly one required case was silently omitted, all five partial vectors passed the verdict function. The function grades supplied evidence. The caller must prove completeness. Operate now rejects each such incomplete positive report. Retain expected case IDs and the suite digest independently at the platform boundary.
* The Systems Pro comparison separated 32 decision states with all signals present. Removing any one of the five signals made an allowed and a denied state indistinguishable. Keep verification, acceptance, budget and receipt state separately queryable.

## Next tests

Use a real disposable installation only after validating its contract and access. Collect clock offsets, event IDs, authorization revision, effect key, receiver sequence, lost response count, time uncertain and actual cost. Avoid logging identities or content. Compare an independent operator against a preregistered manual baseline. Measure how many attempts were abandoned and how many required help. No automated promotion follows from this rehearsal.

## Hourly engineering loop

Run `node scripts/pilot/queue-study.mjs` to exercise blocker memory, stale leases, evidence, changed inputs, cycles and progress. Run `node scripts/pilot/queue.mjs < /path/to/current-ledger.json` to select candidates from a fresh local projection of the Space ledger. The selector is advisory. It never writes to GitHub, Space or a provider.

```json
{
  "leaseUntil": 0,
  "head": "current remote commit",
  "observedHead": "current remote commit",
  "stagnant": 0,
  "items": [
    {"id":"P1","state":"ready","needs":[],"gate":"Deny removed members","input":"access fixture v2","safety":true},
    {"id":"P3","state":"blocked","needs":[],"gate":"Confirm a durable lookup","input":"receiver v1","blockedInput":"receiver v1"},
    {"id":"A2","state":"ready","needs":["A1"],"gate":"Compare latest feasible start","input":"calendar v1"},
    {"id":"A1","state":"done","needs":[],"gate":"Reconcile every slot","input":"snapshot v2","verifiedInput":"snapshot v2","result":"pass","proof":"link to checked evidence"}
  ]
}
```

Use a millisecond lease expiry. Compare the claimed head to GitHub. Validate every proof against the current input before projecting it as done. An input is the affected fixture, contract or dependency version. A new clock time or unrelated commit is insufficient. After two stagnant runs require a materially different experiment marked newExperiment. The selector orders active work first, then safety cases, then queue order. Take at most three. Acquire a lease in the shared ledger using its current sequence and check the claim again before publishing. The model cannot resolve simultaneous writes by itself.

On a busy lease yield. On reconciliation recover actual state from the branch and proof. Escalate a dependency cycle or exhausted queue once. Never repeat a blocked item until its specific failed input changes. Compare the first three real wakes to the model and record lost work, repeated blockers, completions with verified evidence and any conflicts.

In 384 six item synthetic queues, both selectors completed 780 reachable items over six wakes. Remembering failures avoided 3684 repeat selections. Across 2048 eight item queues, ordered retry reached 5384 of 6208 reachable items. The ledger reached 6208 with no unchanged blocked selections. These simulations have fixed work sizes and persistent blockers.
