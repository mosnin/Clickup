# Reviewing a delegated result

[Run the isolated review and allocation studies](./rehearsal.md)

A reviewer can see that delivery succeeded while the evidence was later withdrawn. Reopen the affected criterion, obtain fresh proof, review it independently and request a new acceptance. Keep the settled receipt. Sending again would repeat work without fixing the evidence.

## System boundary

Operate owns the approved task, assignment, receipt ledger and acceptance. A second dispatcher would give two systems a chance to repeat a send after a lost acknowledgement. The internal adapters therefore attach to an existing approved task, and the existing execution path is the only one that can reserve a send.

1. An upstream adapter must authenticate the installation and map it to a workspace, public space and remote scope before calling internal functions. These functions check the stored mapping, version, revision and organization epoch. They do not establish network identity. No public provider webhook or production credentials are supplied here.
2. Provision all three links with `internal.providers.provision`. Use `internal.providerIntake.attach` for a Pipes run, visit and responsibility. The delivery id handles transport retries. The occurrence handles a redelivery with a new id. Changed content for a used key is a conflict. A new loop visit needs a fresh approved task.
3. After the assignment exists, record a Govern decision with `internal.providerAuthority.record`. Keep serial numbers increasing per responsibility. Use the resulting decision id in `internal.executionEffects.begin`. That transaction checks the current assignment, exact intended effect, route, review revision, policy, expiry and remaining ceiling before writing. Reservations are conservative upper bounds in minor units. A lost acknowledgement does not release funds. The receiver must support lookup and stable keys before a live trial.
4. Resolve delivery and finish the attempt. Read `internal.providerEvidence.target` for the current reviewer and input. Deliver a Poggle result with `internal.providerEvidence.ingest`. The adapter must establish the actual verifier identity. A target is a correlation value, never authentication. A disputed input requires reopening. A later pass for that same disputed input cannot erase the conflict.
5. Inspect through `api.operations.inspect`. Pausing a provider with `api.providers.setPaused` affects linked work across the space. Record a reason and use the displayed revision. A fresh decision is required after a route revision. Reconcile existing receipts before any retry. Unlinked work continues on its existing path.

## Bounded checks

Use trusted checkouts of Product Pro, Agent Core Pro and Systems Pro beside this repository. Use the Python environment for the frameworks and the locked Node dependencies for Operate. Capture the test output in a disposable directory.

```sh
run_dir=$(mktemp -d)
OPERATE_SIMULATION=1 node_modules/.bin/vitest run --reporter=verbose --silent=false --maxWorkers=1 tests/providers.test.ts tests/operations-desk.test.ts > "$run_dir/traces.log"
PYTHONPATH="../product-pro:../agent-core-pro" python -B docs/operate-review/check.py "$run_dir/traces.log" > "$run_dir/observations.json"
NODE_PATH="$(realpath ..)" node docs/operate-review/bounds.cjs "$run_dir/observations.json"
```

The portfolio contracts describe review decisions using synthetic records. The cost settings are placeholders and the latency threshold is a proposed pilot target. No agent model or external tool is exercised by the contract check. The send comparison fixes the remaining ceiling at 1500 and varies a hold, reconnection, receiver change, excess amount and commitment amendment. Other authorization inputs remain fixed. The second study holds the owner role fixed and varies the order of four review actions. A solver result of guaranteed applies only to the supplied observations.

For a release review, export the exact Git tree to a separate workspace and pin its revision in a framework.project.v1 manifest. Point architecture-pro at the source copy, product-pro at a copy of product.json with revision specific evidence, and agent-core-pro at workflows.json. Keep evidence outside the tracked specification to avoid a commit referring to itself. Record coverage exclusions and compare with the last reviewed revision.

## Pilot criteria

Before enabling an adapter, confirm the upstream event schema, delivery authentication, identity mapping, revocation order and receiver lookup. Test lost acknowledgement and duplicate delivery in an isolated tenant. Verify one receiver write and one reservation. Pause on any mismatch and retain the original receipts for investigation. The operator trial defined in product.json is still outstanding.

[Duplicate delivery](https://docs.stripe.com/webhooks#handle-duplicate-events), [workflow redrive](https://docs.aws.amazon.com/step-functions/latest/dg/redrive-executions.html) and [independent review](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/review-deployments) informed the failure cases. The local fixtures define the actual tested behavior.
