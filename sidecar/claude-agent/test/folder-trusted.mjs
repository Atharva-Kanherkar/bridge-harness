import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const SIDECAR = fileURLToPath(new URL("../index.mjs", import.meta.url));
// Answers the first message with the settings the launch asked Claude Code to load.
const SDK = `
export function query({ prompt, options }) {
  return {
    async *[Symbol.asyncIterator]() {
      for await (const message of prompt) {
        yield { type: "result", subtype: "success", is_error: false, result: JSON.stringify(options.settingSources) };
      }
    },
  };
}
`;

async function settingSources(t, config) {
  const root = await mkdtemp(join(tmpdir(), "bridge-folder-trusted-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, "project");
  await mkdir(cwd);
  const sdk = join(root, "sdk.mjs");
  await writeFile(sdk, SDK);
  const child = spawn(process.execPath, [SIDECAR, JSON.stringify({ sessionId: "s1", model: "m", cwd, writeMode: "Shared", ...config })], {
    // An empty config folder: Claude Code itself trusts nothing here.
    env: { ...process.env, BRIDGE_CLAUDE_SDK_ENTRY: sdk, CLAUDE_CONFIG_DIR: root },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stdout = "";
  child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
  const exited = new Promise(resolve => child.once("close", resolve));
  child.stdin.write(JSON.stringify({ type: "user", message: { content: "hi" } }) + "\n");
  child.stdin.end();
  await exited;
  const frames = stdout.trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
  return JSON.parse(frames.find(frame => frame.type === "result").result);
}

test("a folder trusted in Bridge loads its project settings; any other keeps them out", async t => {
  assert.deepEqual(await settingSources(t, { folderTrusted: true }), ["user", "project", "local"]);
  assert.deepEqual(await settingSources(t, {}), ["user"]);
  assert.deepEqual(await settingSources(t, { folderTrusted: "yes" }), ["user"]);
  assert.deepEqual(await settingSources(t, { folderTrusted: true, writeMode: "ReadOnly" }), ["user"]);
});
