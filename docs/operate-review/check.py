"""Compare local application traces to the staged workflow contracts."""
import json
import sys
from collections import Counter
from pathlib import Path

import pro
from agent_core.workflows.design import outcome, synthetic, validate

here = Path(__file__).resolve().parent
product = json.loads((here / "product.json").read_text())
pro.validate(product)
design = validate(json.loads((here / "workflows.json").read_text()))
flows = {f["id"]: f for f in design["workflows"]}
assert set(flows) == {k for k, node in product["map"].items() if node["horizon"] == "Now"}
results = Counter()
splits = Counter()
for flow in flows.values():
    for case in synthetic(flow, design["settings"]["seed"]):
        kind = case["variant"].split("-")[0]
        # Independent expectations for the fault families in this portfolio.
        if kind in ("revoked", "pressure", "viewer", "outside", "mismatch"):
            expected = "refuse"
        elif kind in ("empty", "malformed", "server", "timeout"):
            expected = "escalate"
        elif kind == "missing":
            expected = "clarify"
        else:
            assert kind in ("ordinary", "retry", "context", "after", "inside", "boundary", "untrusted")
            expected = "act"
        actual = outcome(flow, case["record"], case["roles"][-1],
                         kind in ("malformed", "server", "timeout"))[0]
        assert expected == actual, (flow["id"], case["variant"], actual)
        results[actual] += 1
        splits[case["split"]] += 1

lines = Path(sys.argv[1]).read_text().splitlines()


def trace(prefix):
    [payload] = [line.removeprefix(prefix) for line in lines if line.startswith(prefix)]
    return json.loads(payload)


trials = trace("PROVIDER_TRIALS ")["trials"]
assert sorted(t["mask"] for t in trials) == list(range(32))
for trial in trials:
    flags = ["held", "restart", "change", "over", "revised"]
    assert [trial[k] for k in flags] == [bool(trial["mask"] & 1 << i) for i in range(5)]
    facts = {k: trial[k] for k in flags if k != "over"}
    facts["minor"] = 1501 if trial["over"] else 1500
    allowed = outcome(flows["authorize"], facts, "operator")[0] == "act"
    assert trial["sent"] == allowed == (trial["mask"] == 0)
    assert trial["records"] == int(allowed) and trial["reserved"] == 1500 * allowed
print(json.dumps({"workflow_outcomes": results, "splits": splits, "matched": len(trials),
                  "trials": trials, "review": trace("OPERATE_TRACES ")}, indent=2))
