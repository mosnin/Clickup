---
name: operate-recovery
description: Diagnose and recover stalled, failed, abandoned, or repeatedly dispatched Operate work without duplicating active execution or hiding the original evidence.
---

Use this skill when an execution plan is stuck, an agent disappeared, a run failed, or work needs reassignment.

1. Call `get_execution_control`, `get_execution_readiness`, `get_task`, and relevant recent events.
2. Identify the latest attempt and its exact state. A fresh dispatched, claimed, or running attempt is active; do not create a duplicate. The control ledger surfaces an active receipt as `stale` after 30 minutes without an execution heartbeat while retaining its `recordedStatus`.
   * On reconnect use `list_wake_inbox` with `pageSize` 50 for the affected agent. The default array only shows the newest 50. Save each delivery ID and pending action before `acknowledge_wake`. Resolve duplicate receipts against existing runs. Checkpoint a page only after all its deliveries are accounted for. Pass `nextCursor` as `cursor` until null, then start a new pass for arrivals during recovery.
3. Check durable wake delivery status and attempts, `acknowledgedAt`, `contextDrifted`, the dispatch and current context fingerprints, estimated token load, claim freshness, agent status, required capabilities, concurrency, dependencies, approval gates, and evidence/error fields. A failed wake means the runtime must recover it from `list_wake_inbox` or its endpoint needs repair; `poll_required` means the wake is waiting in that inbox; a delivered but unacknowledged wake means the endpoint accepted it but agent consumption is unproven; context drift requires re-reading and acknowledgement. None of these conditions by itself justifies duplicating a fresh active attempt.
4. Preserve the failed or abandoned receipt. Never rewrite a terminal outcome.
5. When the ledger reports stale work, call `reconcile_execution_plan`. Confirm its recovered-attempt and released-claim counts. Reconciliation is idempotent and keeps the timed-out attempt as an abandoned receipt with its timeout reason.
6. If the prior attempt is now retryable and the task is ready, dispatch a new wave with a new idempotency key. `dispatch_execution_wave` also reconciles stale receipts transactionally before routing. The new receipt must increment the attempt number.
7. If recovery needs a different agent, constrain the wave to a compatible fleet subset or hand off with a complete context note.
8. Report the cause, the preserved evidence, the recovery action, and any remaining risk.

Do not delete audit history, falsify a success outcome, or force work past a dependency or approval gate.
