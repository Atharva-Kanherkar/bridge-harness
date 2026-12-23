#!/usr/bin/env node
// Adds the most popular themes of Open VSX the way the app does, and checks
// every one (testing/feat-themes-open-vsx.md, C1 to C4, C6 to C8). By hand: it
// uses the network and takes about three minutes.
//
//   node scripts/theme-corpus.mjs            # the list in testing/fixtures/themes/open-vsx.json
//   node scripts/theme-corpus.mjs --renew    # write that list again from today's 60 most downloaded
//
// The packages stay out of the repository. The list holds their names, versions
// and checksums, so a run can say which of them changed since.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const LIST = join(root, "testing/fixtures/themes/open-vsx.json");
const API = "https://open-vsx.org/api";
const json = async url => (await fetch(url, { signal: AbortSignal.timeout(20_000) })).json();

async function current(id) {
  const [publisher, ...name] = id.split(".");
  const detail = await json(`${API}/${publisher}/${name.join(".")}`);
  const sum = await (await fetch(detail.files.sha256, { signal: AbortSignal.timeout(20_000) })).text();
  return { id, version: detail.version, sha256: sum.trim().split(/\s+/)[0] };
}

async function all(ids) {
  const found = [];
  for (let at = 0; at < ids.length; at += 6) found.push(...(await Promise.all(ids.slice(at, at + 6).map(current))));
  return found;
}

if (process.argv.includes("--renew")) {
  const { extensions } = await json(`${API}/-/search?category=Themes&sortBy=downloadCount&sortOrder=desc&size=60`);
  const list = await all(extensions.map(each => `${each.namespace}.${each.name}`));
  writeFileSync(LIST, `${JSON.stringify({ about: "The 60 most downloaded extensions in the Themes category of open-vsx.org.", on: new Date().toISOString().slice(0, 10), extensions: list }, null, 1)}\n`);
}
const { on, extensions } = JSON.parse(readFileSync(LIST, "utf8"));
const now = await all(extensions.map(each => each.id));
const changed = extensions.filter((each, index) => each.sha256 !== now[index].sha256);
console.log(`${extensions.length} extensions, listed on ${on}. Changed since: ${changed.map(each => each.id).join(", ") || "none"}`);

const out = join(mkdtempSync(join(tmpdir(), "open-vsx-")), "packs.ndjson");
const env = { ...process.env, OPEN_VSX_IDS: extensions.map(each => each.id).join(" "), OPEN_VSX_OUT: out };
const run = (command, args) => { const { status } = spawnSync(command, args, { cwd: root, env, stdio: "inherit" }); if (status !== 0) process.exit(status ?? 1); };
run("cargo", ["test", "--quiet", "--manifest-path", "src-tauri/Cargo.toml", "-p", "bridge-core", "--lib", "live_open_vsx", "--", "--ignored"]);
const times = readFileSync(out, "utf8").trim().split("\n").map(line => JSON.parse(line)).filter(line => line.pack).map(line => line.ms).sort((a, b) => a - b);
console.log(`download ms, ${times.length} packs: p50 ${times[Math.ceil(times.length * 0.5) - 1]} p95 ${times[Math.ceil(times.length * 0.95) - 1]} max ${times.at(-1)}`);
run("bunx", ["vitest", "run", "src/themes/vscode.test.ts"]);
