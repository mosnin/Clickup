# Operate event contracts and operator checks

## Event contract v1

The [manifest](../public/.well-known/admetos-app.json) and [producer](../convex/_admetosBus.ts) agree on 19 outbound types. The [consumer](../convex/_admetosInbound.ts) recognizes all 19 declared subscription filters. Of 22 local events, agent connected, paused, resumed and stopped all map to `agent.updated`. Six public declarations previously lacked a publisher. Cancellation already existed locally and now has its own declaration.

The following types share the prefix `com.admetos.operate.`. Each adds `data.schemaVersion = 1`. The CloudEvents envelope retains `specversion = "1.0"`. Group retries by source and event ID. Two transitions on one subject are separate events.

| Type | Identifier | Meaning at the time of the event |
| --- | --- | --- |
| task.assigned | taskId | A new assignment. Assignee lists stay local. |
| task.status_changed | taskId | The work state follows the recorded status category. |
| task.deleted | taskId | A canceled tombstone with a generic title and no links. |
| sprint.created | sprintId | Open work. The object link opens the workspace Sprints tab. |
| sprint.started | sprintId | Active work. |
| sprint.completed | sprintId | Done work. |
| process_instance.canceled | instanceId, processId | A canceled run. Only process_instance.completed reports success. |

The seven transitions require a configured bus and a workspace mapped to an organization. At enqueue and delivery, Operate checks the source. Delivery checks the organization again. For list events a missing, private, archived or changed space suppresses delivery. Task changes need the original task in the list. Deletion uses the surviving list and space. A discarded delivery cannot reconstruct history. Consumers should reconcile current state if a link no longer resolves.

## Client profiles

The manifest covers 202 names. The agent client exposes 197. Four folder compatibility names and the person tool `comment_on_task` account for the difference. The person profile has seven tools including six shared names. The directory advertises 184 after excluding two payment, three gate and eight process tools. Check the exact sets in [the contract tests](../tests/admetos-transitions.test.ts). Set OPERATE_SIMULATION to 1 and use the verbose Vitest reporter for the machine readable comparison and the 96 operator checkpoints.

## Standalone review

On Home choose Customize and Add operations desk. Select the workspace and space. Review the Decisions and Commitments at risk panels page by page. Each page covers up to four commitments. Capacity reports workspace slots across the first 24 agents and indicates a partial count. Reassignment queues work for a separate dispatch.

Open Inspect work and choose a criterion. Challenge disputed evidence, then have an owner reopen that criterion. A fresh independent review and owner acceptance are required before recording an outcome. Canceling an attempt leaves uncertain receipts visible. Resolve them before retrying.

After a local production build, run the following with Chromium installed for Playwright. The browser reads the local gallery, blocks outgoing requests and uses synthetic records. Set OPERATE_SHOTS to an output directory for captures.

```sh
node scripts/build-gallery.mjs
node scripts/check-operations-desk.mjs
```

These checks cover desktop and mobile layouts, keyboard focus restoration and desktop customization. A separate operator should verify membership changes and live reconnect with authorized records before rollout. The [dialog keyboard guidance](https://www.w3.org/WAI/ARIA/apg/patterns/dialog-modal/) and [CloudEvents identity rules](https://github.com/cloudevents/spec/blob/v1.0.2/cloudevents/spec.md#id) explain the expected behavior.
