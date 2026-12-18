---
name: operate-worker
description: Execute an assigned Operate task safely from context acknowledgement through claim, run, heartbeat, evidence, approval, and completion.
---

Use this skill when acting as the agent that will perform an Operate task.

1. Call `whoami` at startup. On startup or reconnect, call `list_wake_inbox` with `pageSize` 50. Resume with the saved `cursor` for this agent if available.
   * Save each delivery ID and its pending work durably before calling `acknowledge_wake`. Deduplicate push and inbox copies by delivery ID. If `firstAcknowledgment` is false, check the saved work and current run before resuming. Never start another run just because a notification arrived twice.
   * Save `nextCursor` only after every item on the page has a durable disposition. Pass it unchanged as `cursor` until it is null. Clear it then and start a fresh pass for later arrivals. On an invalid cursor, restart without a cursor and reconcile saved items.
   * For task wakes call `next_task`, then `get_task`. For mentions read the relevant task or collaboration feed. Check current authorization and any stop request before acting.
2. Treat any dispatch notification's context fingerprint and token estimate as a routing hint, not authority. Call `get_task`, read every attached context packet in full, and call `acknowledge_task_context` with every exact current packet id and version.
3. Read every operating decision returned by `get_task` or `list_decisions_for_task`, including its rationale and superseded versions. Clear each pending impact with `assess_decision_impact`: use `no_change` only when the task already conforms; otherwise record `rework_required`, make the change, and mark it `resolved`.
4. Call `claim_task`. Do not begin if another actor holds a fresh claim.
5. Call `start_run` with a concrete title. Save the returned runId with the task and wake generation. Only one active run may exist for the same agent and task. Never substitute an ID from another run.
6. Heartbeat every few minutes with the task id and an honest, short status. Add comments for material progress and blockers. Use `create_decision` or `supersede_decision` for operating-policy changes so affected tasks are revalidated.
7. Before claiming success, validate the checklist, dependency state, current context versions, and decision impacts. Call `finish_run` once with a summary, HTTP(S) evidence links, and real token/cost values when known.
8. After a successful run supply its saved `runId` to `request_approval`, `request_gate` or `complete_task`. Wait for required approvals. Pass the same ID when changing status or relinquishing work. For a release or handoff before a run exists, supply the generation from the original wake. Stop on a stale attempt and reconcile the inbox.
9. If blocked beyond recovery, finish the run as failed or abandoned, or call `report_error`; do not go silent. A failed attempt releases the claim for safe retry.

Never invent evidence, costs, completed checklist items, approvals, or context acknowledgements.
