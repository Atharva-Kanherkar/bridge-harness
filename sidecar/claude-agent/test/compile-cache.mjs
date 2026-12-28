import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as nodeModule from "node:module";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const SIDECAR = fileURLToPath(new URL("../index.mjs", import.meta.url));

// Reports the environment that Claude Code, and every command it runs, would inherit.
const SDK_FIXTURE = `
export function query() {
  const seen = process.env.NODE_COMPILE_CACHE ?? "none";
  return {
    async supportedModels() { return [{ value: "fixture", displayName: seen }]; },
    close() {},
    async *[Symbol.asyncIterator]() {},
  };
}
`;

test("the module cache serves the sidecar and is not handed on to the agent", { timeout: 15000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "bridge-sidecar-cache-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sdk = join(root, "sdk.mjs");
  const cache = join(root, "cache");
  await writeFile(sdk, SDK_FIXTURE);
  await mkdir(cache);
  const child = spawn(process.execPath, [SIDECAR, JSON.stringify({ catalog: true })], {
    env: { ...process.env, BRIDGE_CLAUDE_SDK_ENTRY: sdk, NODE_COMPILE_CACHE: cache },
    stdio: ["ignore", "pipe", "inherit"],
  });
  let stdout = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
  await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  assert.equal(JSON.parse(stdout.trim().split("\n").at(-1)).models[0].displayName, "none");
  // Node has this cache from version 22.
  if (nodeModule.enableCompileCache) {
    assert.ok((await readdir(cache, { recursive: true })).length > 1, "the sidecar still fills its own cache");
  }
});
