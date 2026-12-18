import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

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
