// Bridge's real Claude sidecar, run against the fake SDK beside this file, for
// src-tauri/bridged/tests/chat_prewarm.rs. Point BRIDGE_CLAUDE_SIDECAR here.
//
// Before the sidecar loads, it records what it was launched with, one file per
// process: `<data dir>/prewarm-e2e/<pid>.json` with the config (argv 2), the
// spawn cwd, and every environment variable with its value hashed. A direct
// chat runs in `<data dir>/chats/<id>`, so the folder is found from the cwd and
// each daemon under test gets its own.
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Only a chat's launch is recorded; a model catalogue read runs elsewhere.
if (basename(dirname(process.cwd())) === "chats") {
  const records = resolve(process.cwd(), "../../prewarm-e2e");
  mkdirSync(records, { recursive: true });
  const hash = (value) => createHash("sha256").update(value).digest("hex");
  const env = Object.fromEntries(Object.keys(process.env).sort().map((name) => [name, hash(process.env[name] ?? "")]));
  writeFileSync(
    join(records, `${process.pid}.json`),
    JSON.stringify({ pid: process.pid, config: JSON.parse(process.argv[2] ?? "{}"), cwd: process.cwd(), env }),
  );
}

process.env.BRIDGE_CLAUDE_SDK_ENTRY = fileURLToPath(new URL("./fake-sdk.mjs", import.meta.url));
await import("../../../sidecar/claude-agent/index.mjs");
