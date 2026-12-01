import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import { platformStatement } from "../app/content/platform.ts";
import Faq from "../app/components/Faq.tsx";
import Download from "../app/download/page.tsx";

const root = new URL("../../", import.meta.url).pathname;
const read = (path) => readFileSync(join(root, path), "utf8");

function sourceFiles(dir) {
  return readdirSync(join(root, dir)).flatMap((name) => {
    const path = `${dir}/${name}`;
    if (statSync(join(root, path)).isDirectory()) return sourceFiles(path);
    return /\.(ts|tsx)$/.test(name) ? [path] : [];
  });
}

// Everything a visitor can read: the README and every source file under landing/app.
// content/changelog.ts is history of past releases and is judged by its own entries.
const publicText = ["README.md", ...sourceFiles("landing/app").filter((file) => !file.endsWith("content/changelog.ts"))];

const escaped = (text) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

test("the README carries the platform statement word for word", () => {
  assert.ok(read("README.md").includes(platformStatement));
});

test("the download page and the FAQ render the shared statement", () => {
  for (const [name, element] of [
    ["download page", createElement(Download)],
    ["FAQ", createElement(Faq)],
  ]) {
    assert.ok(renderToStaticMarkup(element).includes(escaped(platformStatement)), name);
  }
});

test("the statement names no date and makes no promise", () => {
  assert.doesNotMatch(platformStatement, /\b(20\d\d|soon|coming|planned|roadmap)\b/i);
});

test("/download/linux sends a visitor to the download page, not to a release with no file", async () => {
  const { GET } = await import("../app/download/[platform]/route.ts");
  const response = await GET(new Request("https://example.test/download/linux"), { params: Promise.resolve({ platform: "linux" }) });
  assert.equal(response.status, 302);
  assert.equal(response.headers.get("location"), "/download");
});

test("no public text claims a notarized or stapled build outside a sentence that says it is not", () => {
  assert.ok(publicText.length > 20, "the scan found the source files");
  const offenders = [];
  for (const file of publicText) {
    read(file).split("\n").forEach((line, index) => {
      const trimmed = line.trim();
      if (trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*")) return;
      if (!/notarized|stapled/i.test(line)) return;
      if (/\bnot( yet)? notarized\b/i.test(line)) return;
      offenders.push(`${file}:${index + 1}: ${trimmed}`);
    });
  }
  assert.deepEqual(offenders, []);
});

test("no public text calls the download the latest stable release", () => {
  const offenders = publicText.filter((file) => /latest stable/i.test(read(file)));
  assert.deepEqual(offenders, []);
});
