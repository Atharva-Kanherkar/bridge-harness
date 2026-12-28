import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const files = version => ["x64", "arm64"].flatMap(arch => [`bridge-server-${version}-linux-${arch}.tar.gz`, `bridge-server-${version}-linux-${arch}.tar.gz.sha256`]);
const current = readFileSync(join(root, "src/protocol/generated/protocol.ts"), "utf8").match(/major: (\d+), minor: (\d+)/).slice(1).join(".");

function run(t, args, { released = null, env = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "server-release-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "bin"));
  mkdirSync(join(dir, "built"));
  const assets = join(dir, "assets");
  if (released) writeFileSync(assets, `${released.join("\n")}\n`);
  const gh = join(dir, "bin/gh");
  writeFileSync(gh, `#!/usr/bin/env node
const fs = require("fs"), args = process.argv.slice(2), assets = ${JSON.stringify(assets)};
fs.appendFileSync(${JSON.stringify(join(dir, "calls"))}, args.join(" ") + "\\n");
const has = fs.existsSync(assets), read = () => fs.readFileSync(assets, "utf8").split("\\n").filter(Boolean);
if (args[1] === "view") { if (!has) process.exit(1); if (args.includes("assets")) console.log(read().join("\\n")); }
if (args[1] === "create") fs.writeFileSync(assets, "");
if (args[1] === "upload") fs.writeFileSync(assets, [...new Set([...read(), ...args.slice(3, args.indexOf("--clobber"))])].join("\\n"));
if (args[1] === "delete-asset") fs.writeFileSync(assets, read().filter(name => name !== args[3]).join("\\n"));
`);
  chmodSync(gh, 0o755);
  for (const arch of ["x64", "arm64"]) {
    const name = `bridge-server-linux-${arch}.tar.gz`;
    writeFileSync(join(dir, "built", name), arch);
    writeFileSync(join(dir, "built", `${name}.sha256`), spawnSync("sha256sum", [name], { cwd: join(dir, "built"), encoding: "utf8" }).stdout);
  }
  const output = join(dir, "output");
  const out = spawnSync("sh", ["scripts/server-release.sh", ...args.map(arg => arg.replace("BUILT", join(dir, "built")))], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, PATH: `${join(dir, "bin")}:${process.env.PATH}`, GITHUB_REPOSITORY: "example/bridge", GITHUB_REF: "refs/heads/main", GITHUB_EVENT_NAME: "push", GITHUB_SHA: "abc", GITHUB_OUTPUT: output, SERVER_VERSION: current, ...env },
  });
  const lines = file => existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : [];
  return { out, calls: lines(join(dir, "calls")), assets: lines(assets), output: Object.fromEntries(lines(output).map(line => line.split("="))), dir };
}

test("a new protocol version is built and released from main", t => {
  assert.deepEqual(run(t, ["plan"]).output, { version: current, publish: "true", build: "true" });
  assert.deepEqual(run(t, ["plan"], { released: files("1.1") }).output, { version: current, publish: "true", build: "true" });
});

test("a released protocol version is left alone unless asked for", t => {
  assert.deepEqual(run(t, ["plan"], { released: files(current) }).output, { version: current, publish: "false", build: "false" });
  assert.equal(run(t, ["plan"], { released: files(current).slice(1) }).output.publish, "true", "an incomplete one is finished");
  assert.equal(run(t, ["plan"], { released: files(current), env: { GITHUB_EVENT_NAME: "workflow_dispatch" } }).output.publish, "true");
});

test("a branch builds and never releases", t => {
  assert.deepEqual(run(t, ["plan"], { env: { GITHUB_REF: "refs/pull/1/merge" } }).output, { version: current, publish: "false", build: "true" });
});

test("publishing names the version, keeps matching checksums and never becomes Latest", t => {
  const { out, calls, assets, dir } = run(t, ["publish", "BUILT"]);
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual([...assets].sort(), files(current).sort());
  assert.match(calls.find(call => call.startsWith("release create")), /--prerelease --latest=false/);
  assert.equal(spawnSync("sha256sum", ["-c", `bridge-server-${current}-linux-x64.tar.gz.sha256`], { cwd: join(dir, "built") }).status, 0);
});

test("only the oldest versions are removed", t => {
  const old = Array.from({ length: 100 }, (_, minor) => files(`1.${minor}`)).flat();
  const { out, assets } = run(t, ["publish", "BUILT"], { released: old });
  assert.equal(out.status, 0, out.stderr);
  assert.ok(!assets.some(name => name.startsWith("bridge-server-1.0-")));
  assert.ok(assets.includes(files("1.1")[0]) && assets.includes(files(current)[0]));
  assert.equal(assets.length, 400);
});

test("a damaged archive or a strange version is not published", t => {
  const strange = run(t, ["publish", "BUILT"], { env: { SERVER_VERSION: "1.2;x" } });
  assert.notEqual(strange.out.status, 0);
  assert.equal(strange.calls.length, 0);
});

test("the setup script asks for the names the release uses", () => {
  assert.match(readFileSync(join(root, "src-tauri/src/machines/setup.sh"), "utf8"), /name="bridge-server-\$version-linux-\$arch\.tar\.gz"/);
  assert.match(readFileSync(join(root, "src-tauri/src/machines/mod.rs"), "utf8"), /releases\/download\/server"/);
});
