import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { platformStatement } from "../app/content/platform.ts";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");

test("the README carries the platform statement word for word", () => {
  assert.ok(read("../../README.md").includes(platformStatement));
});

test("the download page and the FAQ render the shared statement", () => {
  for (const file of ["../app/download/page.tsx", "../app/components/Faq.tsx"]) {
    const source = read(file);
    assert.match(source, /import \{ platformStatement \} from "..\/content\/platform"/, file);
    assert.ok(source.includes("platformStatement"), file);
  }
});

test("the statement names no date and makes no promise", () => {
  assert.doesNotMatch(platformStatement, /\b(20\d\d|soon|coming|planned|roadmap)\b/i);
});

test("the download page does not call the build notarized", () => {
  assert.doesNotMatch(read("../app/download/page.tsx").replace(/not yet notarized/g, ""), /notarized/i);
});
