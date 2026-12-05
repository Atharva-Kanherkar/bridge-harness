#!/usr/bin/env node
// Bridge's Claude sidecar with one fixture connector added, for Everywhere's
// live eval. Point BRIDGE_CLAUDE_SIDECAR here and BRIDGE_EVERYWHERE_REAL_SIDECAR
// at sidecar/claude-agent/index.mjs.
//
// Only read-only connector runs (a `briefing` config) gain the server; every
// other launch, the warm writing sessions included, passes through unchanged.
// The run's own scope still decides what it may call: the eval scopes lookups
// to `linear-fixture` alone, so none of the person's own connectors is read.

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
