// What the fake models of src-tauri/bridge-client/tests/bench.rs do. The fake
// Claude SDK and the fake `codex` both ask here, so either one can replay,
// stand in for the person, or judge.
//
// Every answer follows from the prompt alone, so a verdict changes only when
// Bridge changes what it asks, runs or grades.
import { writeFileSync } from "node:fs";
import { join } from "node:path";

const between = (text, tag) => text.split(`<${tag}>`)[1]?.split(`</${tag}>`)[0] ?? "";

// The judge: whatever the person put in backticks has to be in the change.
function judge(prompt) {
  const candidate = between(prompt, "candidate");
  const wanted = [...between(prompt, "request").matchAll(/`([^`]+)`/g)].map(([, text]) => text);
  const missing = wanted.filter((text) => !candidate.includes(text));
  return missing.length
    ? { verdict: "reject", reasons: ["Part of the request is not there."], missing }
    : { verdict: "accept", reasons: ["It does what was asked."], missing: [] };
}

// The simulated person: asks for the test once the fix is in.
function person(prompt) {
  return between(prompt, "reply").includes("Fixed double")
    ? { action: "say", message: "Add a test as well", from: [2] }
    : { action: "done" };
}

// The replayed agent: right about double, wrong about triple, and it stops
// halfway through the greeting. `null` is a turn that never ends.
function work(cwd, prompt) {
  const write = (name, text) => writeFileSync(join(cwd, name), text);
  if (prompt.includes("Add a test")) {
    write("added.test.js", 'import test from "node:test";\nimport { double } from "./double.js";\ntest("double(0) is 0", (t) => t.assert.strictEqual(double(0), 0));\n');
    return "Added a test.";
  }
  if (prompt.includes("double(")) {
    write("double.js", "export const double = (n) => n * 2;\n");
    return "Fixed double.";
  }
  if (prompt.includes("triple(")) {
    write("triple.js", "export const triple = (n) => n + 3;\n");
    return "Fixed triple.";
  }
  if (prompt.includes("Greet")) {
    write("greeting.txt", "Hello\n");
    return "Wrote the greeting.";
  }
  if (prompt.includes("Never finish")) {
    write("double.js", "export const double = (n) => {\n");
    return null;
  }
  throw new Error(`the fake model has no answer to: ${prompt}`);
}

export function answer({ instructions, prompt, cwd }) {
  if (instructions.includes("You compare two changes")) return JSON.stringify(judge(prompt));
  if (instructions.includes("You stand in for a person")) return JSON.stringify(person(prompt));
  if (instructions.includes("You are working alone in a copy")) return work(cwd, prompt);
  throw new Error(`the fake model does not know this role: ${instructions}`);
}
