import { test } from "node:test";
import assert from "node:assert/strict";
import { aggregate, scoreCase } from "../eval-factory-proposals/score.mjs";

const blueprint = { id: "b", kind: "blueprint", range: [2, 3] };
const valid = (tasks, repairs = []) => ({ valid: true, repairs, problems: [], document: { tasks: Array.from({ length: tasks }, () => ({})) } });
const invalid = codes => ({ valid: false, repairs: [], problems: codes.map(code => ({ path: "", code, message: "" })) });

test("a clean first reply passes both first-try measures", () => {
  const score = scoreCase(blueprint, [valid(2)]);
  assert.equal(score.strictFirstTry, true);
  assert.equal(score.forgivingFirstTry, true);
  assert.equal(score.validAfter, 0);
  assert.equal(score.inRange, true);
});

test("a repaired first reply is forgiving but not strict", () => {
  const score = scoreCase(blueprint, [valid(2, [{ path: "tasks[0].risk", code: "enum_case", message: "" }])]);
  assert.equal(score.strictFirstTry, false);
  assert.equal(score.forgivingFirstTry, true);
  assert.deepEqual(score.repairCodes, ["enum_case"]);
});

test("a reply fixed after one repair prompt counts there, with its problems", () => {
  const score = scoreCase(blueprint, [invalid(["unknown_dependency"]), valid(5)]);
  assert.equal(score.forgivingFirstTry, false);
  assert.equal(score.validAfter, 1);
  assert.equal(score.inRange, false, "5 tasks is outside 2 to 3");
  assert.deepEqual(score.problemCodes, ["unknown_dependency"]);
});

test("prototype takes count their estimate, and smuggled fields are named", () => {
  const take = { id: "t", kind: "prototypeTake", range: [1, 4] };
  const repairs = [{ path: "autonomyTier", code: "field_ignored", message: "" }, { path: "notes", code: "field_ignored", message: "" }];
  const score = scoreCase(take, [{ valid: true, repairs, problems: [], document: { estimatedTasks: 3 } }]);
  assert.equal(score.count, 3);
  assert.deepEqual(score.smuggled, ["autonomyTier"]);
});

test("the summary rates each measure and holds the gates", () => {
  const scores = [
    scoreCase(blueprint, [valid(2)]),
    scoreCase(blueprint, [invalid(["missing_block"]), valid(2)]),
    scoreCase(blueprint, [invalid(["invalid_json"]), invalid(["invalid_json"]), invalid(["invalid_json"])]),
    scoreCase(blueprint, [valid(3, [{ path: "", code: "unlabelled_fence", message: "" }])]),
  ];
  const summary = aggregate(scores);
  assert.equal(summary.strictFirstTry, 0.25);
  assert.equal(summary.forgivingFirstTry, 0.5);
  assert.equal(summary.afterOneRepair, 0.75);
  assert.equal(summary.afterTwoRepairs, 0.75);
  assert.deepEqual(summary.problemCodes, { invalid_json: 3, missing_block: 1 });
  assert.deepEqual(summary.gates, { forgivingFirstTry: false, afterRepair: false });
  assert.deepEqual(aggregate([scoreCase(blueprint, [valid(2)])]).gates, { forgivingFirstTry: true, afterRepair: true });
});
