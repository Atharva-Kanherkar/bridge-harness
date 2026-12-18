import type { ToolSurface } from "./events";
import { readCheck, type CheckFacet } from "./checks";
import { commandPhrase, leadStep, readCommand, type CommandEffect, type CommandStep } from "./command";

export type ToolVerb = "edit" | "read" | "run" | "search" | "tool";

export type ToolGlyph = "pencil" | "file-plus" | "file" | "folder" | "terminal" | "search" | "globe" | "fork" | "list" | "wrench" | "brain" | "navigation" | "git" | "github" | "mcp";

export type ToolStatus = "running" | "completed" | "failed" | "idle";

export interface ToolCallDisplay {
  verb: ToolVerb;
  glyph: ToolGlyph;
  doing: string;
  done: string;
  target?: string;
  path?: string;
  command?: string;
  intent?: string;
  effect?: CommandEffect;
  steps?: CommandStep[];
  server?: string;
  check?: CheckFacet;
  additions?: number;
  deletions?: number;
  durationMs?: number;
  exitCode?: number;
  patch?: string;
  output?: string;
  pendingIdentity?: boolean;
  background?: boolean;
  sourceCallId?: string;
  passive?: boolean;
  preparing?: boolean;
  progress?: string;
  stopError?: string;
  stopFailedAt?: string;
  statusLabel?: string;
  status: ToolStatus;
  subagent?: SubagentFacet;
}

export interface SubagentFacet {
  providerSessionIds?: string[];
  agentType?: string;
  description?: string;
  prompt?: string;
  status?: "running" | "completed" | "failed";
}

export interface ToolCallSource {
  title?: string;
  text: string;
  status?: string;
  surface: ToolSurface;
  data: Record<string, unknown>;
}

function objectValue(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function carriesPatch(text: string | undefined): boolean {
  if (!text) return false;
  const sample = text.slice(0, 4000);
  return /^@@+ /m.test(sample) || /^diff --git /m.test(sample);
}

function numberValue(value: unknown): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function basename(path: string): string {
  const parts = path.replace(/[/\\]+$/, "").split(/[/\\]/);
  return parts[parts.length - 1] || path;
}

function readExitCode(data: Record<string, unknown>): number | undefined {
  const state = objectValue(data.state);
  const metadata = { ...objectValue(data.metadata), ...objectValue(state.metadata) };
  const rawOutput = objectValue(data.rawOutput);
  const updateRawOutput = objectValue(objectValue(data.update).rawOutput);
  for (const candidate of [
    data.exitCode,
    data.exit_code,
    state.exitCode,
    state.exit_code,
    metadata.exitCode,
    metadata.exit_code,
    metadata.exit,
    rawOutput.exitCode,
    rawOutput.exit_code,
    updateRawOutput.exitCode,
    updateRawOutput.exit_code,
  ]) {
    const parsed = numberValue(candidate);
    if (parsed !== undefined) return Math.trunc(parsed);
  }
  return undefined;
}

function readPatch(source: ToolCallSource, data: Record<string, unknown>, output: string | undefined): string | undefined {
  const state = objectValue(data.state);
  const metadata = { ...objectValue(data.metadata), ...objectValue(state.metadata) };
  for (const candidate of [data.patch, data.diff, data.unifiedDiff, state.diff, state.patch, metadata.diff, metadata.patch]) {
    const value = text(candidate);
    if (value) return value;
  }
  if (Array.isArray(data.changes)) {
    const joined = data.changes
      .map(change => {
        const entry = objectValue(change);
        return text(entry.diff) ?? text(entry.patch) ?? text(entry.unifiedDiff);
      })
      .filter((value): value is string => !!value)
      .join("\n");
    if (joined) return joined;
  }
  const acp = acpDiffPatch(data);
  if (acp) return acp;
  if (carriesPatch(source.text)) return source.text;
  if (carriesPatch(output)) return output;
  return undefined;
}

function acpDiffPatch(data: Record<string, unknown>): string | undefined {
  const blocks = objectValue(data.update).content ?? data.content;
  if (!Array.isArray(blocks)) return undefined;
  const patches = blocks
    .map(block => {
      const entry = objectValue(block);
      if (entry.type !== "diff") return undefined;
      const path = text(entry.path) ?? "file";
      const before = typeof entry.oldText === "string" ? entry.oldText : "";
      const after = typeof entry.newText === "string" ? entry.newText : "";
      if (!before && !after) return undefined;
      const removed = before ? before.split("\n").map(line => `-${line}`) : [];
      const added = after ? after.split("\n").map(line => `+${line}`) : [];
      return [
        `--- a/${path}`,
        `+++ b/${path}`,
        `@@ -1,${removed.length} +1,${added.length} @@`,
        ...removed,
        ...added,
      ].join("\n");
    })
    .filter((value): value is string => !!value);
  return patches.length ? patches.join("\n") : undefined;
}

function readPath(data: Record<string, unknown>): string | undefined {
  const input = objectValue(data.input);
  const state = objectValue(data.state);
  const stateInput = objectValue(state.input);
  const update = objectValue(data.update);
  const rawInput = { ...objectValue(update.rawInput), ...objectValue(data.rawInput) };
  const locations = Array.isArray(update.locations) ? update.locations : data.locations;
  const direct = text(input.file_path) ?? text(input.notebook_path) ?? text(input.path)
    ?? text(data.path) ?? text(stateInput.filePath) ?? text(stateInput.file_path) ?? text(stateInput.path)
    ?? text(rawInput.file_path) ?? text(rawInput.filePath) ?? text(rawInput.TargetFile) ?? text(rawInput.AbsolutePath) ?? text(rawInput.path);
  if (direct) return direct;
  if (Array.isArray(data.paths) && data.paths.length) {
    const first = text(data.paths[0]);
    if (first) return first;
  }
  if (Array.isArray(locations) && locations.length) {
    const first = objectValue(locations[0]);
    const located = text(first.path);
    if (located) return located;
  }
  if (Array.isArray(data.changes)) {
    const first = objectValue(data.changes[0]);
    return text(first.path);
  }
  return undefined;
}

function readPaths(data: Record<string, unknown>): string[] {
  if (Array.isArray(data.paths)) {
    return data.paths.filter((path): path is string => typeof path === "string" && !!path.trim());
  }
  if (Array.isArray(data.changes)) {
    return data.changes.flatMap(change => {
      const path = text(objectValue(change).path);
      return path ? [path] : [];
    });
  }
  return [];
}

function fileChangeTarget(file: string | undefined, data: Record<string, unknown>): string {
  const paths = readPaths(data);
  if (paths.length > 1) {
    return `${basename(paths[0])} + ${paths.length - 1} more`;
  }
  if (file) return file;
  return text(data.tool) ?? text(data.type) ?? text(data.name) ?? "file change";
}

function readStatus(status: string | undefined): ToolStatus {
  if (status === "inProgress" || status === "streaming" || status === "running") return "running";
  if (status === "failed" || status === "error") return "failed";
  if (status === "completed") return "completed";
  return "idle";
}

function acpContentText(data: Record<string, unknown>): string | undefined {
  const blocks = objectValue(data.update).content ?? data.content;
  if (!Array.isArray(blocks)) return undefined;
  const joined = blocks
    .map(block => {
      const entry = objectValue(block);
      const inner = objectValue(entry.content);
      return text(inner.text) ?? text(entry.text);
    })
    .filter((value): value is string => !!value)
    .join("\n");
  return joined || undefined;
}

function acpRawOutput(data: Record<string, unknown>): string | undefined {
  const candidate = data.rawOutput ?? objectValue(data.update).rawOutput;
  const plain = text(candidate);
  if (plain) return plain;
  const bag = objectValue(candidate);
  const direct = text(bag.combinedOutput) ?? text(bag.formatted_output) ?? text(bag.output);
  if (direct) return direct;
  const stdout = text(bag.stdout);
  const stderr = text(bag.stderr);
  if (stdout && stderr) return `${stdout}\n${stderr}`;
  return stdout ?? stderr;
}

function readAgentsStatesOutput(data: Record<string, unknown>): string | undefined {
  const state = objectValue(data.state);
  const agentsStates = objectValue(data.agentsStates) ?? objectValue(state.agentsStates);
  if (!agentsStates || Object.keys(agentsStates).length === 0) return undefined;
  const threadId = text(data.threadId) ?? text(state.threadId);
  const entry = threadId ? objectValue(agentsStates[threadId]) : objectValue(Object.values(agentsStates)[0]);
  return text(entry.message) ?? text(entry.output);
}

function readOutput(source: ToolCallSource, data: Record<string, unknown>): string | undefined {
  const state = objectValue(data.state);
  const direct = text(data.aggregatedOutput) ?? text(data.output) ?? text(state.output)
    ?? acpContentText(data)
    ?? acpRawOutput(data)
    ?? readAgentsStatesOutput(data);
  if (direct) return direct;
  const body = source.text ?? "";
  if (!body.trim()) return undefined;
  if (source.title && body.trim() === source.title.trim()) return undefined;
  return body;
}

function readAgentLifecycleStatus(data: Record<string, unknown>): SubagentFacet["status"] | undefined {
  const state = objectValue(data.state);
  const agentsStates = objectValue(data.agentsStates) ?? objectValue(state.agentsStates);
  if (!agentsStates || Object.keys(agentsStates).length === 0) return undefined;
  const threadId = text(data.threadId) ?? text(state.threadId);
  const entry = threadId ? objectValue(agentsStates[threadId]) : objectValue(Object.values(agentsStates)[0]);
  const status = text(entry.status);
  if (status === "inProgress" || status === "streaming" || status === "running") return "running";
  if (status === "failed" || status === "error") return "failed";
  if (status === "completed") return "completed";
  return undefined;
}

function readSubagent(source: ToolCallSource, data: Record<string, unknown>): SubagentFacet | undefined {
  const state = objectValue(data.state);
  const input = { ...objectValue(data.input), ...objectValue(state.input), ...objectValue(data.arguments) };
  const name = (text(data.name) ?? text(data.tool) ?? "").toLowerCase();
  const dataType = String(data.type ?? "");
  const isTaskName = name === "task" || name === "agent";
  const isCollabAgent = dataType === "collabAgentToolCall";
  const pickType = (bag: Record<string, unknown>): string | undefined =>
    text(bag.subagent_type) ?? text(bag.subagentType) ?? text(bag.agent) ?? text(bag.agentType) ?? text(bag.mode);
  const pickPrompt = (bag: Record<string, unknown>): string | undefined =>
    text(bag.prompt) ?? text(bag.task) ?? text(bag.instructions) ?? text(bag.query);
  const hasTypeField = pickType(input) ?? pickType(data);
  const hasPromptField = pickPrompt(input) ?? pickPrompt(data);
  const isTaskLikeDynamic = (dataType === "dynamicToolCall" || dataType === "mcpToolCall") && hasTypeField !== undefined && hasPromptField !== undefined;
  if (!isTaskName && !isCollabAgent && !isTaskLikeDynamic) return undefined;
  const toolName = text(data.name) ?? text(data.tool);
  const agentType = pickType(input) ?? pickType(data);
  const description = text(input.description) ?? text(input.taskName) ?? text(input.label) ?? text(input.summary)
    ?? text(data.description) ?? (source.title && source.title !== toolName ? source.title : undefined);
  const prompt = pickPrompt(input) ?? pickPrompt(data);
  const lifecycleStatus = readAgentLifecycleStatus(data);
  if (!agentType && !description && !prompt && !isCollabAgent) return undefined;
  const metadata = { ...objectValue(data.metadata), ...objectValue(state.metadata) };
  const receiverIds = Array.isArray(data.receiverThreadIds) ? data.receiverThreadIds.filter((id): id is string => typeof id === "string") : [];
  const providerSessionIds = [...new Set([
    ...receiverIds,
    ...(isCollabAgent ? Object.keys(objectValue(data.agentsStates)) : []),
    ...[text(metadata.sessionId) ?? text(metadata.sessionID)].filter((id): id is string => Boolean(id)),
  ])];
  return { agentType, description, prompt, status: lifecycleStatus, ...(providerSessionIds.length ? { providerSessionIds } : {}) };
}

export function readToolCall(source: ToolCallSource): ToolCallDisplay {
  const data = source.data;
  const path = readPath(data);
  let output = readOutput(source, data);
  const subagent = readSubagent(source, data);
  const backgroundLaunch = Boolean(subagent && output?.includes("Async agent launched successfully"));
  if (backgroundLaunch) { output = undefined; subagent!.status = "running"; }
  const common = {
    path,
    output,
    additions: numberValue(data.additions),
    deletions: numberValue(data.deletions),
    durationMs: numberValue(data.durationMs),
    exitCode: readExitCode(data),
    status: backgroundLaunch ? "running" as const : readStatus(source.status),
    subagent,
    background: data.background === true,
    sourceCallId: text(data.sourceCallId),
    passive: data.passive === true,
    preparing: data.phase === "preparing",
    progress: text(data.progress),
    stopError: text(data.stopError),
    stopFailedAt: text(data.stopFailedAt),
    statusLabel: source.status === "backgrounded" ? "Started in background" : source.status === "stopped" ? "Stopped" : source.status === "unknown" ? "Outcome unknown" : undefined,
  };
  const named = namedToolFacet(source, data);
  if (data.phase === "preparing") {
    named.doing = "Preparing";
    named.target = text(data.name) ?? named.target;
    named.intent = undefined;
  }
  const command = named.command ?? (named.verb === "run" ? text(data.command) : undefined);
  return {
    ...common,
    ...named,
    glyph: (command ? commandGlyph(command) : undefined) ?? named.glyph,
    check: named.verb === "run" ? readCheck(command, output) : undefined,
    path: named.path ?? path,
    command,
    pendingIdentity: named.pendingIdentity
      && (common.status === "running" || source.status === "pending")
      && !output && !subagent,
    patch: named.verb === "edit" ? readPatch(source, data, output) : undefined,
  };
}

function commandGlyph(command: string): ToolGlyph | undefined {
  const glyph = leadStep(readCommand(command))?.glyph;
  return glyph === "git" || glyph === "github" ? glyph : undefined;
}

function mcpFacet(server: string, tool: string): { verb: ToolVerb; glyph: ToolGlyph; doing: string; done: string; target?: string; server: string } {
  const label = server.replace(/^claude_ai_/i, "").replaceAll("_", " ");
  return { verb: "tool", glyph: /github/i.test(server) ? "github" : "mcp", doing: `Using ${label}`, done: `Used ${label}`, target: tool || undefined, server };
}

type NamedFacet = {
  verb: ToolVerb; glyph: ToolGlyph; doing: string; done: string; target?: string; command?: string; path?: string; server?: string; pendingIdentity?: boolean;
  intent?: string; effect?: CommandEffect; steps?: CommandStep[];
};

function shellFacet(raw: string | undefined, fallback: string, intent?: string): NamedFacet {
  if (!raw) return { verb: "run", glyph: "terminal", doing: "Running", done: "Ran", target: fallback, intent };
  const reading = readCommand(raw);
  const command = reading.script;
  const phrase = commandPhrase(reading);
  if (!phrase) return { verb: "run", glyph: "terminal", doing: "Running", done: "Ran", target: command, command, intent, effect: reading.effect };
  return { ...phrase, command, intent, steps: reading.steps.length > 1 ? reading.steps : undefined };
}

function unticked(title: string): string {
  return title.replace(/^`([\s\S]*)`$/, "$1");
}

const ACP_TOOL_KINDS: Record<string, { verb: ToolVerb; glyph: ToolGlyph; doing: string; done: string }> = {
  think: { verb: "tool", glyph: "brain", doing: "Thinking", done: "Thought" },
  switch_mode: { verb: "tool", glyph: "navigation", doing: "Switching mode", done: "Switched mode" },
  read: { verb: "read", glyph: "file", doing: "Reading", done: "Read" },
  edit: { verb: "edit", glyph: "pencil", doing: "Editing", done: "Edited" },
  delete: { verb: "edit", glyph: "pencil", doing: "Deleting", done: "Deleted" },
  move: { verb: "edit", glyph: "pencil", doing: "Moving", done: "Moved" },
  search: { verb: "search", glyph: "search", doing: "Searching", done: "Searched" },
  execute: { verb: "run", glyph: "terminal", doing: "Running", done: "Ran" },
  fetch: { verb: "search", glyph: "globe", doing: "Fetching", done: "Fetched" },
};

function namedToolFacet(source: ToolCallSource, data: Record<string, unknown>): NamedFacet {
  const state = objectValue(data.state);
  const input = { ...objectValue(data.input), ...objectValue(state.input) };
  const name = text(data.name) ?? text(data.tool);
  const dataType = String(data.type ?? "");
  const title = source.title ?? "";
  const path = readPath(data);
  const file = path ? basename(path) : undefined;

  if (dataType === "mcpToolCall" && text(data.server)) {
    return mcpFacet(text(data.server)!, (text(data.tool) ?? "").replaceAll("_", " "));
  }

  if (name) {
    const key = name.toLowerCase();
    if (key === "bash" || key === "shell") {
      return shellFacet(text(input.command) ?? text(data.command), title || "command", text(input.description)?.trim());
    }
    if (key === "read") return { verb: "read", glyph: "file", doing: "Reading", done: "Read", target: file ?? "file" };
    if (key === "edit" || key === "multiedit" || key === "notebookedit") return { verb: "edit", glyph: "pencil", doing: "Editing", done: "Edited", target: fileChangeTarget(file, data) };
    if (key === "write") return { verb: "edit", glyph: "file-plus", doing: "Writing", done: "Wrote", target: fileChangeTarget(file, data) };
    if (key === "patch" || key === "apply_patch") return { verb: "edit", glyph: "pencil", doing: "Editing", done: "Edited", target: fileChangeTarget(file, data) };
    if (key === "grep" || key === "glob") {
      const pattern = text(input.pattern);
      return { verb: "search", glyph: "search", doing: "Searching", done: "Searched", target: pattern ? `“${pattern}”` : "files" };
    }
    if (key === "websearch") return { verb: "search", glyph: "globe", doing: "Searching the web", done: "Searched the web", target: text(input.query) };
    if (key === "webfetch") return { verb: "search", glyph: "globe", doing: "Fetching", done: "Fetched", target: text(input.url) };
    if (key === "task" || key === "agent") return { verb: "tool", glyph: "fork", doing: "Delegating", done: "Delegated", target: text(input.description) };
    if (key === "todowrite") return { verb: "tool", glyph: "list", doing: "Updating tasks", done: "Updated tasks" };
    if (key.startsWith("mcp__")) {
      const parts = name.replace(/^mcp__/, "").split("__");
      const server = parts[0] ?? name;
      const tool = parts.slice(1).join(" ").replaceAll("_", " ") || name;
      return mcpFacet(server, tool);
    }
    return { verb: "tool", glyph: "wrench", doing: `Using ${name}`, done: `Used ${name}`, target: title || undefined };
  }

  if (source.surface === "diff" || dataType.includes("patch") || dataType.includes("fileChange")) {
    return { verb: "edit", glyph: "pencil", doing: "Editing", done: "Edited", target: fileChangeTarget(file, data) };
  }
  if (dataType === "readFile" || /^read /i.test(title)) {
    const named = file ?? (title.replace(/^read /i, "") || undefined);
    return { verb: "read", glyph: "file", doing: "Reading", done: "Read", target: named ?? "file" };
  }
  const rawInput = { ...objectValue(objectValue(data.update).rawInput), ...objectValue(data.rawInput) };
  const rawOutput = { ...objectValue(objectValue(data.update).rawOutput), ...objectValue(data.rawOutput) };
  const acpCommand = text(data.command)
    ?? text(rawInput.command)
    ?? text(rawInput.commandLine)
    ?? text(rawInput.CommandLine)
    ?? text(rawOutput.commandLine);
  if (dataType === "commandExecution" || acpCommand) {
    const command = acpCommand ?? (title ? unticked(title) : undefined);
    const intent = data.kind === "execute" && title && unticked(title) !== command ? title : undefined;
    return shellFacet(command, "command", intent);
  }
  if (dataType === "webSearch") {
    return { verb: "search", glyph: "globe", doing: "Searching the web", done: "Searched the web", target: title || undefined };
  }
  const acp = ACP_TOOL_KINDS[String(data.kind ?? "")];
  if (acp) {
    if (acp.verb === "run") return shellFacet(title ? unticked(title) : undefined, "command");
    return { ...acp, target: file ?? (title || undefined) };
  }
  const action = text(title)?.trim();
  if (action) return { verb: "tool", glyph: "wrench", doing: `Running: ${action}`, done: `Finished: ${action}` };
  return { verb: "tool", glyph: "wrench", doing: "Using a tool", done: "Used a tool", pendingIdentity: true };
}

export function isToolLive(call: ToolCallDisplay, turnActive: boolean, runtimeActive = true): boolean {
  return runtimeActive && call.status === "running" && (turnActive || call.background === true);
}
