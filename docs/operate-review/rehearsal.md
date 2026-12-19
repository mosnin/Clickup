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
node scripts/pilot/run.mjs --cancel-before-send
node_modules/.bin/vitest run --maxWorkers=2 tests/{allocation,commitments,execution-authority,execution-dispatch,handoffs,operations-desk,operations,providers,recovery-interruption,recovery,review-coverage}.test.ts tests/ui/{operations-desk,staffing-advice}.test.tsx
```

The optional evaluator uses esbuild from the locked toolchain. Without POGGLE_ROOT, run.mjs reports fixture evidence. That run cannot count as Poggle verification. No hosted services, deployment tokens, live payment instruments or real people are required.

The harness creates a disposable directory, generates temporary identities and starts Convex on loopback. It uses the full schema and loads the modules used by the rehearsal. The local copy omits external identity setup, cron jobs and Node actions. Mail, realtime notifications and indexing use inert handlers. Only the disposable copy has the seed functions. Real access checks, mutations, HTTP signature validation, persistence and recovery run against synthetic data. This is not a test of a live identity provider or notification delivery.

## What a pass means

1. Two independent clients preview a single free slot. Both see it. Exactly one dispatch wins. A removed member and an owner and agent from another workspace lose access. An agent restricted to specific lists cannot inspect the entire plan.
2. One signed visit, a repeated visit under a second delivery ID and a conflicting revision produce exactly one responsibility. The same decision under two deliveries produces one authorization. Replay identity and business identity are distinct.
3. One sender process writes to a local HTTP receiver backed by SQLite. The receiver commits and drops the connection. Operate records uncertainty. Restart both stores. A repeat of begin must not authorize a second send. A fresh process retrieves the stored receipt. A wrong sequence cannot settle it. A repeated confirmation is inert.
4. The receiver records one write, the budget ledger holds 800 of 1500 synthetic USD minor units, and the inspector agrees. The optional evaluator signs a four case decision over the observed facts and verifies the scope and evidence locally. A second human identity still has to review the criterion. The owner accepts and records the observed result.
5. Withdrawal disputes verification and makes acceptance stale. A reviewer cannot reopen the criterion as owner. A stale form cannot overwrite the new revision. Old evidence fails. A new decision, fresh review and renewed acceptance restore revision 2. The other criterion retains its original subject and pass. Recheck the ledgers.

The default run drops an acknowledgement after a write. The cancellation run kills the worker while its call to begin is pending, after Operate has committed a reservation. It queues cancellation, restarts Operate and checks that 800 minor units remain reserved. A separate SQLite receiver records a durable invalidation and refuses a delayed write after reopening. Operate applies that proof once, restarts and replays it. Expect zero writes, one release and zero remaining units. The printed intervals measure this fixture, including restart time.

The receiver, installation, grant and customer identities are synthetic. A real provider rotation, authenticated receiver, prolonged partition, billing reconciliation and independent operator trial remain open.

## How to reconcile a stopped send

Keep funds reserved after cancellation, timeout, a failed lookup or a missing receipt. Only a trusted receiver can establish that the matching sequence never applied and can no longer apply. The internal observation must match the action, receiver, workspace, digest, sequence and invalidation. A confirmed effect keeps its debit. An absence releases only the amount on the original decision, atomically with the receipt. An inconsistent balance aborts both changes. A replay changes neither.

A released decision remains used. A retry needs a new grant and the exact previous absent sequence. An old effect without a decision ID cannot support automatic release. Keep its debit reserved for manual reconciliation against the original receiver and budget ledger. Never infer the amount from the current grant.

The signed fixture in tests/providers.test.ts pauses and removes the installation, advances the workspace epoch and provisions new links. A retired key or epoch creates zero deliveries. Configuring two different keys for the same provider, space, epoch and revision returns 503 for that generation. Remove the obsolete binding and retry the same delivery ID. A single valid key admits one delivery and one responsibility across replay.

## When staffing advice is available

Read waveCoverage beside the daily usage and capacity values. The 24 hour query reads up to 1001 waves to detect overflow beyond 1000. A truncated observation is a lower bound on history. The desk hides both the capacity number and staffing comparison until complete evidence is available. Dispatch keeps its existing policy, preview token and queue order. The boundary tests use both empty waves to isolate the advice change and populated waves to check a saturated daily policy.

## Adapter contract

POST /admetos/operate/review is an opt in Convex HTTP endpoint. No public app rewrite, provider installation or remote environment changes are included. Without OPERATE_REVIEW_BINDINGS the route returns 404. In an isolated setup this variable is a JSON list of unique key IDs with distinct per installation secrets and pinned provider, workspaceId, spaceId, org, epoch, remoteScope, installation and revision. Poggle also pins reviewerId and requiredChecks. Rotate the binding when the installation generation or its evidence policy changes. Never commit keys.

Send application/json with exactly version 1, keyId, delivery, revision and payload. Sign the raw bytes with the existing Admetos timestamp protocol. The handler derives scope from configuration and lets the internal mutation recheck current authorization. Only pipes can attach, govern can record a decision and poggle can attest to evidence. The endpoint accepts no task execution instructions. Positive evidence must include exactly one passing result per required key in payload.checks. A failure or withdrawal must omit that field. Keep required checks independent of supplied observations.

Success and idempotent replay return 204. Malformed input, authentication failure, wrong scope, conflict, size and coverage errors are terminal for that payload. Reconcile a conflict before resubmitting. Missing required checks return 422. An unavailable service returns 503. Preserve the delivery ID across bounded retries. A receipt from the external provider still needs upstream verification and a trusted mapping to this narrow adapter. An authenticated adapter assertion alone cannot prove the upstream source.

## Repeatable findings

* The 3 worker study ran 512 graphs in six orders. Ordered selection missed 570 optima. Scarcity first missed 90. Matching missed 0.
* The 4 worker study ran 65,536 distinct ordered graphs once. Ordered selection missed 21,857 optima. Scarcity first missed 5,938. Matching missed 0. An independent permutation oracle scored every graph. A separate enumeration covers 256 multi slot cases.
* The comparison consumes existing eligible pairs and policy capacity. A clipped daily window or missing task suppresses the comparison. It cannot edit the dispatch token or assign a task. Its objective is maximum unit task count. Deadline feasibility, reviewer independence, cost optimization and protected work need separate constraints.
* Poggle agreed on 243 complete five case vectors. One passed, 31 held, 211 failed. When exactly one required case was silently omitted, all five partial vectors passed the verdict function. The function grades supplied evidence. The caller must prove completeness. Operate now rejects each such incomplete positive report. Retain expected case IDs and the suite digest independently at the platform boundary.
* Poggle evaluated ten local signed review states. The state one tick before expiry was eligible. At expiry and one tick later the state was stale. A superseded revision and changed run were also stale. Installation replacement, incomplete contributor history and an unknown stop flag were unconfirmed. An active stop and a reviewer conflict each blocked review.
* Systems Pro reconciled the 1500 unit ceiling. A 900 unit proposal exceeded the ceiling by 200 during uncertainty and fit after invalidation. After a confirmed 800, another 700 fit and 701 exceeded the ceiling by one.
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

## 036a · One reviewer

Open **Check a review window** in Roadmap staffing with complete dispatch history. This is an independent calculation with manually entered ticks. It cannot confirm eligibility, change assignments or renew evidence. Assume one eligible reviewer and one tick of work. Confirmation is inclusive. The deadline permits completion at that tick. Evidence must still be valid at the start. A locked interval includes its start and excludes its end. Existing commitments and confirmation stay fixed. Cost is the number of ticks added to one bound.

Try confirmation 2, finish by 6, busy from 2 and free again at 4. Expiry 3 or 4 requires fresh evidence through tick 4. Expiry 5 allows a start at 4. Set both expiry and deadline to 4 and neither change alone suffices. The independent test enumerates all 9,604 inputs on ticks 0 through 6 with ordered interval endpoints.

Run `node_modules/.bin/vitest run tests/review-window.test.ts tests/ui/staffing-advice.test.tsx tests/providers.test.ts`. The signed visit test prepares a delivery before removal, retains both keys, delivers in both orders after reinstall and repeats after dispatch. Require one current delivery, responsibility and wake.

## P3b · Observer interruption

Use the cancellation command above. The child now commits the invalidation in SQLite and dies before settlement. After a backend restart, verify 800 held, reopen the receiver without write access, try a late write and race two separate clients. Require zero receiver writes, one release, one replay and a zero reservation after a further restart. The ordinary dropped acknowledgement run remains the positive write control.

## Competing reviews and interrupted proof

Select **Compare two reviews**. Give each job confirmation 0 and deadline 1. Set evidence expiry to 2 for the first job and 1 for the second. Allow either reviewer, with A free and B busy from 0 until 1. Each job fits alone, but both need A at tick 0. Extending the first deadline to 2 restores feasibility. Alternatively, remove B's lock and both can start at 0. The locks belong to reviewers across both jobs. The simulation returns one valid assignment or a least extension of a single bound. Unknown is never proof of impossibility. Run `node_modules/.bin/vitest run tests/review-pair.test.ts` to compare with enumeration.

Run `node scripts/pilot/run.mjs --race-visit --cancel-before-send` with the local dependencies above. Race two current signed deliveries with distinct IDs and different due times. Either can win. Replay after dispatch and require one stored delivery with the winning due time on its work, one handoff and one assignment wake for that task. Cancellation hides the closed receiver database from its first reader after invalidation. A failed lookup must leave the same sequence and 800 reserved, with no retry. Restore the store and time settlement through two concurrent observers. Compare with the default run, where the original write committed and its debit survives.

## Three competing reviews and interrupted proof submission

Run `node_modules/.bin/vitest run tests/review-{pair,schedule}.test.ts tests/ui/staffing-advice.test.tsx`. In Roadmap open Check a review window, compare two reviews and include a third. Set all confirmations and both busy intervals to zero. Finish all three by tick 1. Either reviewer can take the first two, whose evidence expires at 1. Only A can take the third, whose evidence expires at 2. Every pair fits, but all three need three slots and have two. Move the third deadline to 2 to use A at 1. Reducing the third expiry to 1 now requires fresh evidence. No time is reserved.

Each job takes one tick. At most two other jobs can displace it from earlier slots, so the first three free slots per eligible reviewer suffice. The search examines at most 216 combinations and minimizes ticks added to a single bound. Incomplete searches without a witness return unknown. This does not cover simultaneous changes to multiple bounds or handoffs that consume two reviewers at once.

The cancellation command above also kills a separate reader after a successful read of durable absence and before submitting proof. The first check after restart must still show 800 reserved and no release. Read again, race two submissions, and require one new settlement, one replay and no write. Restart and replay once more. The default run is the committed write control.

## Restricted reviewers and lost settlement acknowledgement

Give reviews 1 and 2 only A with confirmation 0, deadline 1 and expiry 1. Give review 3 only B with confirmation 0, deadline 2 and expiry 2. Leave both calendars open. Of the three possible slots, only A at 0 can serve the first two reviews. The display must name both. In the simulation, allow either reviewer for one of those two and verify B can take that job at 0 and review 3 at 1. This grants no permissions.

Run the local cancellation command with and without `--lose-settlement-ack`. In the fault case the parent commits the observation and kills the waiting worker before replying. Restart the store before either observer retries. Require one released decision, zero reserved and zero writes. Both retries must be replays of the original settlement. Restart again and verify the decision, including its release time, is unchanged. The control expects only one replay in the race.

### Fixed windows and contradictory receipts

Repeat the restricted pair example above. Before editing eligibility, check that both possible transfers to B appear as alternatives requiring approval. Set review 3 to finish by 1. B now has no spare slot and neither suggestion should remain. The simulation assumes approval by the proposed start and cannot change permissions or reserve a reviewer.

Run the cancellation control with `--lose-settlement-ack`, then add `--conflicting-confirmation`. After restart, submit a confirmation for the same reference without an invalidation. Require a receipt conflict and identical stored facts before allowing the normal replays. A validation error alone does not satisfy this check.

### Delayed approval and concurrent confirmation

In the restricted pair example, set reviewer change approval to tick 1. Both transfers expire. Keep that approval time, make A busy from 1 until 2, extend both bounds on review 2 to 2 and have review 3 finish by 1. Only review 2 can move to B. Clearing approval must mark transfer options unknown without changing the original schedule.

Run the same local cancellation control with `--lose-settlement-ack --race-confirmation`. The confirmation and original absence use independent clients. Require a receipt conflict for the former and replay for the latter. Restart before checking the stored facts. The extra restart is included in the reported verification time.
