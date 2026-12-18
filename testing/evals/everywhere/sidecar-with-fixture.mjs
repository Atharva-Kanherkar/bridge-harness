#!/usr/bin/env node

import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const real = process.env.BRIDGE_EVERYWHERE_REAL_SIDECAR;
if (!real) {
  process.stdout.write(
    JSON.stringify({ type: "result", subtype: "error_sidecar", is_error: true, result: "set BRIDGE_EVERYWHERE_REAL_SIDECAR" }) + "\n",
  );
  process.exit(1);
}

const raw = process.argv[2];
if (raw) {
  const config = JSON.parse(raw);
  if (config.briefing) {
    config.mcpServers = {
      ...(config.mcpServers ?? {}),
      "linear-fixture": {
        type: "stdio",
        command: process.execPath,
        args: [path.join(here, "fixture-mcp.mjs")],
        env: { BRIDGE_FIXTURE_MCP_LOG: process.env.BRIDGE_FIXTURE_MCP_LOG ?? "" },
      },
    };
    process.argv[2] = JSON.stringify(config);
  }
}

await import(pathToFileURL(real).href);
