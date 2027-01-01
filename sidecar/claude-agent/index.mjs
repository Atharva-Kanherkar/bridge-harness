#!/usr/bin/env node
import { stopFrame, childPermissions, withChildPermissions } from "./subagents.mjs";
// Bridge ↔ Claude Agent SDK sidecar.
//
// Replaces the per-turn `claude -p` spawn. One long-lived process drives a
// single streaming-input `query()`, so multiple turns share one session (fixing
// the `-p` "exit after one turn" problem). It speaks the same newline-delimited
// wire protocol the Rust adapter already used with `claude -p`:
//
//   stdin  (Rust → sidecar): control frames
//     {"type":"user","message":{"role":"user","content":[{"type":"text","text":"…"}]}}
//     {"type":"control_request","request":{"subtype":"interrupt"}}
//     {"type":"mcp_call","id":"…","tool":"mcp__…","arguments":{…}}  (mcp-call.mjs)
//   stdout (sidecar → Rust): raw SDK messages (system/assistant/stream_event/
//     user/result), one JSON object per line — the exact shapes Bridge's
//     normalize_claude_message_with_state already understands.
//
// Config arrives as a single JSON argument (argv[2]):
//   { sessionId, model, cwd, resume, instructions, writeMode, plugins, mcpServers,
//     timing, toolSelection, incognito }  (timing: report each turn as a
//     system/bridge_timing frame. toolSelection: the servers that a chat denies
//     and the skills that the chat keeps. incognito: write no transcript.)

import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { buildOptions, catalogOptions, connectorReadPolicy } from "./options.mjs";
import { createCommitRules } from "./commit-rules.mjs";
import { userContentBlocks } from "./input.mjs";
import { createSessionFrame } from "./session-frame.mjs";
import { probeUsage, readContextUsage } from "./usage.mjs";
import { createAskRelay } from "./ask.mjs";
import { isTrustedFolder } from "./trust.mjs";
import { createDirectCall } from "./mcp-call.mjs";
import { createAppControl } from "./app-control.mjs";
import { connectorsToAwait, isAppRuntime, isDirectCall, wireServerName } from "./briefing.mjs";
import { allConnected, connectorUnavailableFrame, settleWorkflowConnectors } from "./workflow-connectors.mjs";
import { createTurnTiming } from "./timing.mjs";
import { inProcessServers } from "./mcp-proxy.mjs";

// Which copy of the Agent SDK to load.
//
// With a Bridge-managed payload installed, the Rust side sets
// BRIDGE_CLAUDE_SDK_ENTRY to that installation's `sdk.mjs`. Unset — the default,
// and the case for every existing install — this resolves the bundled dependency
// exactly as it did before. ESM ignores NODE_PATH, so an explicit module entry is
// the only way to redirect a bare specifier.
const sdkEntry = process.env.BRIDGE_CLAUDE_SDK_ENTRY;
const bootStarted = performance.now();
const { query } = sdkEntry
  ? await import(pathToFileURL(sdkEntry).href)
  : await import("@anthropic-ai/claude-agent-sdk");

const sdkImportedMs = Math.round(performance.now() - bootStarted);

// Node opened this process's module cache when it started. Claude Code and the
// commands it runs inherit the environment, and must not fill the same folder.
delete process.env.NODE_COMPILE_CACHE;

// A closed pipe means the parent can no longer receive protocol frames. Exit
// unsuccessfully instead of trying to report another frame to that same pipe.
process.stdout.on("error", () => process.exit(1));

function writeFrame(frame) {
  // Await the write callback, not just write()'s return value: even a write
  // below the high-water mark may still be buffered when process.exit runs.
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

// Push-driven async iterable of SDKUserMessage: turns arrive on stdin over the
// life of the process and are fed into the one streaming query.
function makeInputStream() {
  const queue = [];
  let wake = null;
  let closed = false;
  return {
    push(message) {
      // A turn released after stdin closed has nobody to answer it.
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

// A workflow run's write calls wait on Bridge's answer; see ask.mjs.
const asks = createAskRelay(writeFrame);
// The chat's team rules for its commit hook; Bridge sends them in a
// `commit_rules` frame before a turn (see commit-rules.mjs).
const commitRules = createCommitRules();
const sessionFrame = createSessionFrame();
const options = config.catalog === true
  ? catalogOptions()
  : buildOptions({ ...config, projectTrusted: config.folderTrusted === true || isTrustedFolder(config.cwd) }, asks.ask, commitRules, sessionFrame);

// An interactive chat serves Bridge's stdio servers in-process, so Claude Code
// starts without waiting for every connector first (see mcp-proxy.mjs).
// Briefings, workflows and catalogue discovery keep their exact options.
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
// Only an interactive chat asks for per-turn timing; every other run keeps its
// exact frame sequence.
const turnTiming = config.timing === true
  ? createTurnTiming({
    // performance.now() counts from process start, so boot includes Node's own.
    processToSdkImportMs: Math.round(bootStarted) + sdkImportedMs,
    sdkImportMs: sdkImportedMs,
    queryCreatedMs: Math.round(performance.now()),
  })
  : null;

// The one approved tool call a connector action launch may make without a
// model turn. Inert unless the briefing carries an exact action.
const directCall = createDirectCall({
  exactAction: isDirectCall(config.briefing) ? config.briefing.exactAction : null,
  request: (request) => run.request(request),
  writeFrame,
});

// A chat serves any of its servers under its own access mode. A personal-app
// connection runtime (a turnless briefing) serves its one server; Rust has
// already applied the requesting chat's access mode before sending.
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

// A workflow run, or a briefing turn that loads account connectors natively,
// waits for those connectors to come up (see workflow-connectors.mjs). If one
// never connects, the run ends with an error frame instead of a turn that
// could only answer "I have no tools". Every other launch sends at once.
const awaited = connectorsToAwait(config.briefing);
let connectorsUnavailable = false;
let connectorsReady = awaited.waitFor.length
  ? settleWorkflowConnectors(run, awaited).then(async ({ statuses }) => {
    if (allConnected(awaited.waitFor, statuses)) return;
    connectorsUnavailable = true;
    await writeFrame(connectorUnavailableFrame(awaited.waitFor, statuses, sessionId));
  })
  : null;

// Catalogue discovery is a short-lived control-plane request. It uses the
// installed SDK/CLI itself, so new provider releases appear without a Bridge
// code change. No user turn is submitted and the normal stream pump is skipped.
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

// Control frames from Rust.
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let frame;
  try { frame = JSON.parse(trimmed); } catch { return; }
  if (frame.type === "user") {
    // Forward content blocks as-is: image attachments arrive as
    // `[{type:"image",source:{...}}, …]` beside the text block. Flattening
    // here would silently drop them — the exact failure image paste exists
    // to remove. See input.mjs for the shapes this tolerates.
    const blocks = userContentBlocks(frame);
    if (blocks) {
      turnTiming?.userFrame();
      const message = userMessage(sessionFrame.observe(blocks));
      if (connectorsReady) connectorsReady = connectorsReady.then(() => { if (!connectorsUnavailable) input.push(message); });
      else input.push(message);
    }
  } else if (frame.type === "control_response") {
    // One channel, two askers with their own request ids: a workflow run's
    // write (`wf-N`, ask.mjs) and a subagent's prompt (`child-permission-N`).
    if (!asks.resolve(frame)) permissions.respond(frame);
  } else if (frame.type === "mcp_call") {
    void directCall(frame).catch(() => {});
  } else if (frame.type === "app_control") {
    void appControl(frame).catch(() => {});
  } else if (frame.type === "commit_rules") {
    commitRules.set(frame.rules);
  } else if (frame.type === "session_frame") {
    sessionFrame.hold(frame.text);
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

// After each turn, report the live window as Claude Code measures it. One read
// in flight at most, and never awaited by the pump: a slow or missing control
// request must not hold up the next turn's frames.
let contextRead = null;
function reportContextUsage() {
  if (contextRead) return;
  contextRead = readContextUsage(run)
    .then((frame) => (frame ? writeFrame(frame) : undefined))
    .catch(() => {})
    .finally(() => { contextRead = null; });
}

// A streaming query caches Claude's credential state. Browser login updates
// the vendor store, but cannot repair that already-running query. Retire only
// a failed subscription-auth result, after forwarding it intact, so Bridge's
// normal EOF cleanup lets the next turn resume this session in a fresh query.
function needsFreshLoginQuery(message) {
  return message?.type === "result"
    && (message.is_error === true || message.subtype?.startsWith("error"))
    && typeof message.result === "string"
    && /^(?:not (?:logged|signed) in\b|failed to authenticate:.*\b(?:oauth|session|access token|refresh token)\b|(?:your )?(?:oauth (?:session|token)|access token|refresh token|session|credentials?)\b.{0,80}\b(?:expired|revoked)\b)/i.test(message.result.trim());
}

// Pump SDK messages straight to stdout as newline JSON.
try {
  for await (const message of run) {
    turnTiming?.observe(message);
    await writeFrame(message);
    if (needsFreshLoginQuery(message)) {
      // Some SDK versions return async cleanup despite typing close() as void.
      // Wait for the transcript flush and child shutdown before exiting. The
      // typed failure above remains the sole error frame if cleanup rejects.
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
