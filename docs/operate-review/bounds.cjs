// Finite observation test over the exact application traces produced by check.py.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { solve, verify } = require("systems-pro/src/bounds.cjs");
const { trials, review } = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const fields = ["held", "restart", "change", "over", "revised"];
const reports = [];
function check(name, rows, observe, decision) {
  const views = new Map();
  const worlds = rows.map((row, index) => {
    const state = JSON.stringify(observe(row));
    const action = JSON.stringify(decision(row));
    if (!views.has(state)) views.set(state, new Map());
    views.get(state).set(action, index);
    return {seen: ["review", state], paths: [{actions: ["inspect", action], usage: [1]}]};
  });
  const input = {schema: "systems.bounds.v2", worlds, limits: [1], coupled: []};
  const result = solve(input);
  const ambiguity = [...views.values()].filter(actions => actions.size > 1);
  assert.equal(result.reason, ambiguity.length ? "observation_conflict" : "guaranteed");
  if (!ambiguity.length) verify(input, result);
  reports.push({name, worlds: rows.length, distinct: views.size, reason: result.reason,
    ambiguous: ambiguity.length, witnessRows: [...(ambiguity[0]?.values() ?? [])]});
}
for (const omit of [null, ...fields]) {
  check(omit ? "without " + omit : "all signals", trials,
    row => fields.filter(k => k !== omit).map(k => row[k]), row => row.sent);
  assert.equal(reports.at(-1).ambiguous, omit ? 1 : 0);
}
for (const keys of [["verification"], ["acceptance"], ["verification", "acceptance"]]) {
  check(keys.join(" and "), review, row => keys.map(k => row[k]),
    row => [row.reopen, row.challenge, row.accept, row.observe]);
}
console.log(JSON.stringify(reports, null, 2));
