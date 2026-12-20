#!/usr/bin/env node
import { stopFrame, childPermissions, withChildPermissions } from "./subagents.mjs";

import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { buildOptions, catalogOptions, connectorReadPolicy } from "./options.mjs";
import { userContentBlocks } from "./input.mjs";
import { probeUsage, readContextUsage } from "./usage.mjs";
import { createAskRelay } from "./ask.mjs";
import { isTrustedFolder } from "./trust.mjs";
import { createDirectCall } from "./mcp-call.mjs";
import { createAppControl } from "./app-control.mjs";
import { connectorsToAwait, isAppRuntime, isDirectCall, wireServerName } from "./briefing.mjs";
import { allConnected, connectorUnavailableFrame, settleWorkflowConnectors } from "./workflow-connectors.mjs";
import { createTurnTiming } from "./timing.mjs";
import { inProcessServers } from "./mcp-proxy.mjs";

const sdkEntry = process.env.BRIDGE_CLAUDE_SDK_ENTRY;
const bootStarted = performance.now();
const { query } = sdkEntry
  ? await import(pathToFileURL(sdkEntry).href)
  : await import("@anthropic-ai/claude-agent-sdk");

const sdkImportedMs = Math.round(performance.now() - bootStarted);

process.stdout.on("error", () => process.exit(1));

function writeFrame(frame) {
  return new Promise((resolve, reject) => {
    process.stdout.write(JSON.stringify(frame) + "\n", (error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

async function fail(message) {
  try {
    await writeFrame({ type: "result", subtype: "error_sidecar", is_error: true, result: message });
  } finally {
    process.exit(1);
  }
}

let config;
try {
  config = JSON.parse(process.argv[2] ?? process.env.BRIDGE_CLAUDE_CONFIG ?? "{}");
} catch (error) {
  await fail(`Invalid sidecar config: ${error?.message ?? error}`);
}

const { sessionId } = config;

if (config.usage === true) {
  const frame = await probeUsage(query, config);
  await writeFrame(frame);
  process.exit(frame.type === "claude_usage" ? 0 : 1);
}

function makeInputStream() {
  const queue = [];
  let wake = null;
  let closed = false;
  return {
    push(message) {
      if (closed) return;
      queue.push(message);
      if (wake) { wake(); wake = null; }
    },
    close() {
      closed = true;
      if (wake) { wake(); wake = null; }
    },
    async *[Symbol.asyncIterator]() {
      while (true) {
        while (queue.length) yield queue.shift();
        if (closed) return;
        await new Promise((resolve) => { wake = resolve; });
      }
    },
  };
}

const input = makeInputStream();

function userMessage(content) {
  return {
    type: "user",
    message: { role: "user", content },
    parent_tool_use_id: null,
    ...(sessionId ? { session_id: sessionId } : {}),
  };
}

const asks = createAskRelay(writeFrame);
const options = config.catalog === true
  ? catalogOptions()
  : buildOptions({ ...config, projectTrusted: isTrustedFolder(config.cwd) }, asks.ask);

let servedInProcess = {};
if (config.catalog !== true && !config.briefing && !config.workflow && options.mcpServers) {
  options.mcpServers = inProcessServers(options.mcpServers, { cwd: options.cwd });
  servedInProcess = Object.fromEntries(Object.values(options.mcpServers)
    .filter((entry) => entry?.type === "sdk" && entry.instance?.callTool)
    .map((entry) => [wireServerName(entry.name), entry.instance]));
}

const permissions = childPermissions(writeFrame, sessionId);
if (config.catalog !== true) withChildPermissions(options, permissions);
const run = query({ prompt: input, options });
const turnTiming = config.timing === true
  ? createTurnTiming({
    processToSdkImportMs: Math.round(bootStarted) + sdkImportedMs,
    sdkImportMs: sdkImportedMs,
    queryCreatedMs: Math.round(performance.now()),
  })
  : null;

const directCall = createDirectCall({
  exactAction: isDirectCall(config.briefing) ? config.briefing.exactAction : null,
  request: (request) => run.request(request),
  writeFrame,
});

const appRuntimeServer = isAppRuntime(config.briefing) ? config.briefing.appRuntime.server : null;
const servesAppRuntime = (name) => wireServerName(name) === wireServerName(appRuntimeServer);
const appControl = createAppControl({
  enabled: appRuntimeServer !== null
    || (Boolean(config.mcpServers?.bridge) && !config.briefing && !config.workflow && config.catalog !== true),
  status: () => run.mcpServerStatus(),
  request: (request) => run.request(request),
  writeFrame,
  mayRead: appRuntimeServer !== null ? servesAppRuntime : connectorReadPolicy(config),
  serverAllowed: appRuntimeServer !== null ? servesAppRuntime : () => true,
  callInProcess: (name, tool, args) => servedInProcess[wireServerName(name)]?.callTool(tool, args) ?? null,
});

const awaited = connectorsToAwait(config.briefing);
let connectorsUnavailable = false;
let connectorsReady = awaited.waitFor.length
  ? settleWorkflowConnectors(run, awaited).then(async ({ statuses }) => {
    if (allConnected(awaited.waitFor, statuses)) return;
    connectorsUnavailable = true;
    await writeFrame(connectorUnavailableFrame(awaited.waitFor, statuses, sessionId));
  })
  : null;

if (config.catalog === true) {
  try {
    const models = await run.supportedModels();
    await writeFrame({ type: "model_catalog", models });
    run.close();
    process.exit(0);
  } catch (error) {
    await fail(`Claude model catalogue error: ${error?.message ?? error}`);
  }
}

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let frame;
  try { frame = JSON.parse(trimmed); } catch { return; }
  if (frame.type === "user") {
    const blocks = userContentBlocks(frame);
    if (blocks) {
      turnTiming?.userFrame();
      const message = userMessage(blocks);
      if (connectorsReady) connectorsReady = connectorsReady.then(() => { if (!connectorsUnavailable) input.push(message); });
      else input.push(message);
    }
  } else if (frame.type === "control_response") {
    if (!asks.resolve(frame)) permissions.respond(frame);
  } else if (frame.type === "mcp_call") {
    void directCall(frame).catch(() => {});
  } else if (frame.type === "app_control") {
    void appControl(frame).catch(() => {});
  } else if (frame.type === "stop_task" || frame.type === "stop_background_task") {
    void stopFrame(run, frame, writeFrame);
  } else if (frame.type === "control_request" && frame?.request?.subtype === "interrupt") {
    asks.denyPending();
    void run.interrupt().catch(() => {});
  }
});
rl.on("close", () => {
  asks.close();
  permissions.close();
  input.close();
});

let contextRead = null;
function reportContextUsage() {
  if (contextRead) return;
  contextRead = readContextUsage(run)
    .then((frame) => (frame ? writeFrame(frame) : undefined))
    .catch(() => {})
    .finally(() => { contextRead = null; });
}

function needsFreshLoginQuery(message) {
  return message?.type === "result"
    && (message.is_error === true || message.subtype?.startsWith("error"))
    && typeof message.result === "string"
    && /^(?:not (?:logged|signed) in\b|failed to authenticate:.*\b(?:oauth|session|access token|refresh token)\b|(?:your )?(?:oauth (?:session|token)|access token|refresh token|session|credentials?)\b.{0,80}\b(?:expired|revoked)\b)/i.test(message.result.trim());
}

try {
  for await (const message of run) {
    turnTiming?.observe(message);
    await writeFrame(message);
    if (needsFreshLoginQuery(message)) {
      try { await run.close(); } catch {}
      process.exit(1);
    }
    if (message?.type === "result") {
      reportContextUsage();
      const timing = turnTiming?.finish();
      if (timing) await writeFrame(timing);
    }
  }
} catch (error) {
  await fail(`Claude Agent SDK error: ${error?.message ?? error}`);
}
process.exit(0);
