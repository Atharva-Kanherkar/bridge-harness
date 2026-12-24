/**
 * Tool-call display data — the one place per-provider payload archaeology lives.
 *
 * One tool call arrives in as many shapes as there are providers: a Claude
 * `tool_use` block with a `name` and an `input`, a Codex ACP item with a `type`,
 * an OpenCode part with a nested `state`, a Cursor ACP `toolCall` with a `kind`.
 * The renderer used to read those apart inline, one `data.foo ?? data.bar` at a
 * time, which meant every new field the transcript wanted to show — an exit
 * code, a patch — widened an ad-hoc bag of reads spread across a component.
 *
 * Naming the shape once means the summary row, the diff, and the terminal block
 * cannot disagree about what a call was. Since #488 this runs once, at
 * ingestion: `src/transcript/codec.ts` calls `readToolCall` and the reducer
 * stamps the result onto `ConversationItem.tool`, so nothing re-derives it per
 * render and no component has to know what a provider called its fields.
 *
 * React-free on purpose, so it can be tested and reused as plain data.
 */

import type { ToolSurface } from "./events";
import { readCheck, type CheckFacet } from "./checks";
import { commandPhrase, leadStep, readCommand, type CommandEffect, type CommandStep } from "./command";
import { acpFileDiffs } from "./lineDiff";
import { titledTool, type TitledTool } from "./titledTool";

export type ToolVerb = "edit" | "read" | "run" | "search" | "tool";

/** Which icon the row wears. A key, not a component. */
export type ToolGlyph = "pencil" | "file-plus" | "file" | "folder" | "terminal" | "search" | "globe" | "fork" | "list" | "wrench" | "brain" | "navigation" | "git" | "github" | "mcp";

export type ToolStatus = "running" | "completed" | "failed" | "idle";

export interface ToolCallDisplay {
  verb: ToolVerb;
  glyph: ToolGlyph;
  /** Present tense, while it runs: "Editing". */
  doing: string;
  /** Past tense, once it has: "Edited". */
  done: string;
  /** What was acted on — a basename, a search pattern, a command. */
  target?: string;
  /** The full path, when `target` is only its basename. */
  path?: string;
  /** The command as typed, for the terminal block, out of the harness's shell wrapper. */
  command?: string;
  /**
   * The harness's own one-line account of the call: Claude's and OpenCode's
   * `Bash` `description`. Never written by Bridge or asked of a model.
   */
  intent?: string;
  /** What a shell command does to the machine, its strongest step winning. */
  effect?: CommandEffect;
  /** A shell command's steps, present only when it chains two or more. */
  steps?: CommandStep[];
  /** The MCP server a `mcp` or `github` glyph call went through, as named. */
  server?: string;
  /** A build, test, typecheck or lint run, drawn as a check row. */
  check?: CheckFacet;
  additions?: number;
  deletions?: number;
  durationMs?: number;
  /** Present only where the provider actually reports one. */
  exitCode?: number;
  /** A unified diff this call carries, to render inline. */
  patch?: string;
  /** Everything else it produced. */
  output?: string;
  /** Empty pending/running call whose action has not been named yet. */
  pendingIdentity?: boolean;
  /** Tracked work with a lifecycle independent of its assistant turn. */
  background?: boolean;
  /** The launcher and its task are one logical operation. */
  sourceCallId?: string;
  /** A user-started watcher is a process, but does not imply model activity. */
  passive?: boolean;
  /** The model is still composing arguments; the tool has not started yet. */
  preparing?: boolean;
  /** Latest provider-reported progress, shown without opening the timeline. */
  progress?: string;
  /** Why the provider did not stop this background process when the person asked. */
  stopError?: string;
  /** When that refusal arrived, so a repeat of the same reason still reads as new. */
  stopFailedAt?: string;
  /** A reported terminal state that does not imply a successful check. */
  statusLabel?: string;
  status: ToolStatus;
  /**
   * A harness-spawned nested subagent (issue #667): the model asked its own
   * runtime to run a subagent, outside any Bridge delegation. Present only
   * when the normalized tool shape carries a task-like payload (a `Task`
   * tool name, or a collab-agent item type); never inferred from prose.
   */
  subagent?: SubagentFacet;
}

/**
 * The task payload a nested subagent call carries: what it was asked to do
 * (`prompt`), what it was called (`description`), and which agent was named
 * (`agentType`). All three are provider vocabulary, read from the tool input
 * bag — never from a harness id.
 *
 * A collab-agent lifecycle record may have none of those fields but still
 * carries a child status in `agentsStates`; `status` surfaces that lifecycle
 * so the UI does not conflate "parent tool call completed" with "child
 * subagent finished".
 */
export interface SubagentFacet {
  providerSessionIds?: string[];
  agentType?: string;
  description?: string;
  prompt?: string;
  status?: "running" | "completed" | "failed";
}

/**
 * Everything `readToolCall` needs, whether it came off the live stream or out
 * of the forest. Structural on purpose: the codec builds one of these before a
 * `ConversationItem` exists.
 */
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

/**
 * Whether a string really is a unified diff.
 *
 * Deliberately stricter than `looksLikeDiff` in `components/highlight.ts`, and
 * deliberately not a call to it: that predicate is loose on purpose, because it
 * decides how to render output nobody has classified, and it lives in a module
 * that pulls in the whole syntax-highlighting stack. Claiming `patch` is a
 * stronger statement — the transcript will show this inline, by default — so it
 * wants a hunk header or a git header, nothing inferred.
 */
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

/** Every place a provider has been seen to put an exit code. */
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

/** The diff a file change carries, wherever the provider chose to hang it. */
function readPatch(source: ToolCallSource, data: Record<string, unknown>, output: string | undefined): string | undefined {
  const state = objectValue(data.state);
  const metadata = { ...objectValue(data.metadata), ...objectValue(state.metadata) };
  for (const candidate of [data.patch, data.diff, data.unifiedDiff, state.diff, state.patch, metadata.diff, metadata.patch]) {
    const value = text(candidate);
    if (value) return value;
  }
  // ACP file changes arrive as a list of per-file changes, each with its own
  // diff. Joined in order so a multi-file edit reads as one patch.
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
  const acp = acpFileDiffs(data).flatMap(diff => diff.patch ?? []);
  if (acp.length) return acp.join("\n");
  // Some providers only ever put the diff in the body. Taken last, and only
  // when it is unmistakably a diff.
  if (carriesPatch(source.text)) return source.text;
  if (carriesPatch(output)) return output;
  return undefined;
}

function readPath(data: Record<string, unknown>): string | undefined {
  const input = objectValue(data.input);
  const state = objectValue(data.state);
  const stateInput = objectValue(state.input);
  const update = objectValue(data.update);
  const rawInput = { ...objectValue(update.rawInput), ...objectValue(data.rawInput) };
  // The update repeats what the start said, or corrects it.
  const locations = Array.isArray(data.locations) && data.locations.length ? data.locations : update.locations;
  const direct = text(input.file_path) ?? text(input.notebook_path) ?? text(input.path)
    ?? text(data.path) ?? text(stateInput.filePath) ?? text(stateInput.file_path) ?? text(stateInput.path)
    ?? text(rawInput.file_path) ?? text(rawInput.filePath) ?? text(rawInput.TargetFile) ?? text(rawInput.AbsolutePath) ?? text(rawInput.path) ?? text(rawInput.Path);
  if (direct) return direct;
  if (Array.isArray(data.paths) && data.paths.length) {
    const first = text(data.paths[0]);
    if (first) return first;
  }
  // ACP names the files a call touched in `locations`.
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

/** Paths a file-change event names after bridge-core normalization. */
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

/**
 * A pathless file-change row used to render as the bare word "files". Prefer
 * the files the event actually named, then the provider's own tool/type, so
 * the label still says what kind of edit it was.
 */
function fileChangeTarget(file: string | undefined, data: Record<string, unknown>): string {
  const paths = readPaths(data);
  if (paths.length > 1) {
    return `${basename(paths[0])} + ${paths.length - 1} more`;
  }
  if (file) return file;
  return text(data.tool) ?? text(data.type) ?? text(data.name) ?? "file change";
}

function readStatus(status: string | undefined): ToolStatus {
  // An ACP call is `pending` before it starts and while it waits for permission.
  if (status === "inProgress" || status === "streaming" || status === "running" || status === "pending") return "running";
  if (status === "failed" || status === "error") return "failed";
  if (status === "completed") return "completed";
  return "idle";
}

/**
 * ACP hangs a tool call's output on the update's content blocks rather than on
 * a field named for it, so a Cursor tool row used to render with nothing under
 * it while the same call under Codex showed its terminal output.
 */
function acpContentText(data: Record<string, unknown>): string | undefined {
  // An update's content replaces what the call started with.
  for (const blocks of [data.content, objectValue(data.update).content]) {
    if (!Array.isArray(blocks)) continue;
    const joined = blocks
      .map(block => acpBlockText(objectValue(block)))
      .filter((value): value is string => !!value)
      .join("\n");
    if (joined) return joined;
  }
  return undefined;
}

/**
 * One content block as text. Media is named rather than dropped, in the words
 * `content_text` in `bridge-core/src/acp_events.rs` uses for a message.
 */
function acpBlockText(block: Record<string, unknown>): string | undefined {
  const entry = block.type === "content" ? objectValue(block.content) : block;
  if (entry.type === "image") return contentLink("Image", entry.uri);
  if (entry.type === "audio") return contentLink("Audio", undefined);
  if (entry.type === "resource_link") return contentLink(text(entry.title) ?? text(entry.name) ?? "Resource", entry.uri);
  if (entry.type === "resource") {
    const resource = objectValue(entry.resource);
    return text(resource.text) ?? contentLink("Resource", resource.uri);
  }
  return text(entry.text) ?? text(objectValue(entry.content).text);
}

/** A `data:` uri is the content itself, not an address worth showing. */
function contentLink(label: string, uri: unknown): string {
  const address = text(uri);
  return address && !address.startsWith("data:") ? `[${label}](${address})` : `[${label}]`;
}

/**
 * Command output without the report some agents wrap it in: how long it took,
 * how it exited, then "Command output:". Every other agent sends the output bare.
 */
function withoutExitReport(output: string): string | undefined {
  const report = /^(?:Duration: [^\r\n]*\r?\n)?(Command (?:exited with code -?\d+|was terminated by signal or canceled)\.)\r?\n\r?\n(?:Command output:(?:\r?\n|$)|No output from the command\.\s*$)/.exec(output);
  if (!report) return output;
  return text(output.slice(report[0].length)) ?? (report[1].startsWith("Command was") ? report[1] : undefined);
}

/** ACP agents can also place tool output in `rawOutput` (a string or structured result bag). */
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

/** Read a child subagent's result out of a Codex `agentsStates` bag. */
function readAgentsStatesOutput(data: Record<string, unknown>): string | undefined {
  const state = objectValue(data.state);
  const agentsStates = objectValue(data.agentsStates) ?? objectValue(state.agentsStates);
  if (!agentsStates || Object.keys(agentsStates).length === 0) return undefined;
  const threadId = text(data.threadId) ?? text(state.threadId);
  const entry = threadId ? objectValue(agentsStates[threadId]) : objectValue(Object.values(agentsStates)[0]);
  return text(entry.message) ?? text(entry.output);
}

/** The output behind a tool row: explicit output, else the item's own body. */
function readOutput(source: ToolCallSource, data: Record<string, unknown>): string | undefined {
  const state = objectValue(data.state);
  const direct = text(data.aggregatedOutput) ?? text(data.output) ?? text(state.output)
    ?? acpContentText(data)
    ?? acpRawOutput(data)
    ?? readAgentsStatesOutput(data);
  if (direct) return withoutExitReport(direct);
  const body = source.text ?? "";
  if (!body.trim()) return undefined;
  // A title echoed back as the body is not output, it is the title again.
  if (source.title && body.trim() === source.title.trim()) return undefined;
  return withoutExitReport(body);
}

/**
 * A harness-spawned nested subagent, read off the normalized tool shape.
 *
 * Recognized provider-neutrally: a `Task`-named tool (any casing, `name` or
 * `tool`, top level or nested under the part's `state.input`), or a
 * collab-agent item type. A `dynamicToolCall`/`mcpToolCall` is only claimed
 * when it carries both a subagent-type field and a prompt field, so generic
 * MCP tools never become subagent rows. An ACP `kind: "other"` without a task
 * payload stays a generic tool row.
 */
/** Read a child subagent's lifecycle status out of a Codex `agentsStates` bag. */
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
  // A bare collab-agent lifecycle record (e.g. a completed `wait`) may carry
  // neither type, description, nor prompt, but it still owns a child result
  // that the transcript should surface.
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

/** Read one tool call's display shape out of whatever the provider sent. */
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
  // Claude streams a tool call's start before the model has finished writing
  // its arguments; nothing runs until the snapshot lands. Say so, rather than
  // claiming a command is running while it is still being composed.
  if (data.phase === "preparing") {
    named.doing = "Preparing";
    named.target = text(data.name) ?? named.target;
    // The description is still being written; a half sentence is not intent.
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
    // Keep the call in the reduction, but do not narrate an anonymous start.
    // Actual output and terminal results remain inspectable even if the
    // provider never supplies a name or a recognized action category.
    pendingIdentity: named.pendingIdentity
      && common.status === "running"
      && !output && !subagent,
    // Only edits show a diff inline; a read whose body happens to be a diff is
    // still just output.
    patch: named.verb === "edit" ? readPatch(source, data, output) : undefined,
  };
}

/// A shell call wears its program's mark when there is one: `git …` the git
/// mark, `gh …` GitHub's. Read off the step the command is named by, so a
/// chain that leads with `git status` is still git work.
function commandGlyph(command: string): ToolGlyph | undefined {
  const glyph = leadStep(readCommand(command))?.glyph;
  return glyph === "git" || glyph === "github" ? glyph : undefined;
}

/// An MCP call, named by its server. GitHub's own server wears GitHub's mark;
/// every other server gets `mcp`, and the renderer resolves a connector logo
/// from `server` or falls back to the wrench.
function mcpFacet(server: string, tool: string): { verb: ToolVerb; glyph: ToolGlyph; doing: string; done: string; target?: string; server: string } {
  const label = server.replace(/^claude_ai_/i, "").replaceAll("_", " ");
  return { verb: "tool", glyph: /github/i.test(server) ? "github" : "mcp", doing: `Using ${label}`, done: `Used ${label}`, target: tool || undefined, server };
}

type NamedFacet = {
  verb: ToolVerb; glyph: ToolGlyph; doing: string; done: string; target?: string; command?: string; path?: string; server?: string; pendingIdentity?: boolean;
  intent?: string; effect?: CommandEffect; steps?: CommandStep[];
};

/// A shell call, read into its steps. The row is named by the step that
/// matters most; `command` is the script without the harness's wrapper.
function shellFacet(raw: string | undefined, fallback: string, intent?: string): NamedFacet {
  if (!raw) return { verb: "run", glyph: "terminal", doing: "Running", done: "Ran", target: fallback, intent };
  const reading = readCommand(raw);
  const command = reading.script;
  const phrase = commandPhrase(reading);
  if (!phrase) return { verb: "run", glyph: "terminal", doing: "Running", done: "Ran", target: command, command, intent, effect: reading.effect };
  return { ...phrase, command, intent, steps: reading.steps.length > 1 ? reading.steps : undefined };
}

/// Cursor titles an ACP `execute` call with the command in backticks.
function unticked(title: string): string {
  return title.replace(/^`([\s\S]*)`$/, "$1");
}

/** Verb, glyph, wording and target — the half of the shape that depends on
 *  *which* tool ran rather than on how it went. */
/**
 * The verbs ACP names its tool categories with. Cursor and every other ACP
 * agent send one of these on `data.kind`; without them the transcript could
 * only guess from the title, which is how a Cursor read used to render as an
 * anonymous "Using a tool".
 */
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

/** Titles that say a command ran without saying which. */
const GENERIC_COMMAND_TITLE = /^(?:(?:run|running|execute|executing)(?: (?:a |the )?(?:shell |terminal )?command)?|shell|bash|terminal|command)[\s.…]*$/i;

/** Titles that start with their own verb. */
const ACTION_TITLE = /^(?:read|reading|search|searching|searched|find|finding|found|grep|glob|look|looking|list|listing|fetch|fetching|fetched|open|opening|think|thinking|switch|switching|delete|deleting|move|moving|rename|renaming)\s/i;

function searchedFor(input: Record<string, unknown>): string | undefined {
  return text(input.pattern) ?? text(input.query) ?? text(input.Query) ?? text(input.Pattern) ?? text(input.url) ?? text(input.Url);
}

/** Whether every diff a call carries is of a file that did not exist before. */
function isCreation(data: Record<string, unknown>): boolean {
  const diffs = acpFileDiffs(data);
  return diffs.length > 0 && diffs.every(diff => diff.created);
}

function titledFacet(titled: TitledTool, file: string | undefined, input: Record<string, unknown>, data: Record<string, unknown>): NamedFacet | undefined {
  if (titled.server) return mcpFacet(titled.server, titled.name.replaceAll("_", " "));
  if (!titled.action) {
    if (data.kind === "execute") return undefined;
    const name = titled.name.replaceAll("_", " ");
    return { verb: "tool", glyph: "wrench", doing: `Using ${name}`, done: `Used ${name}`, target: file };
  }
  const { on, ...action } = titled.action;
  if (on === "nothing") return action;
  if (on === "query") {
    const query = searchedFor(input);
    if (action.glyph === "globe") return { ...action, ...(query ? { doing: `${action.doing} for`, done: `${action.done} for`, target: query } : {}) };
    return { ...action, target: query ? `“${query}”` : "files" };
  }
  if (on === "url") return { ...action, target: searchedFor(input) };
  return { ...action, target: file ?? (action.glyph === "folder" ? "a folder" : "a file") };
}

function namedToolFacet(source: ToolCallSource, data: Record<string, unknown>): NamedFacet {
  // Claude puts the arguments on `input`; OpenCode nests them under the part's
  // `state`. Merged so the branches below can read one bag.
  const state = objectValue(data.state);
  const input = { ...objectValue(data.input), ...objectValue(state.input) };
  // Claude names the tool `name`, OpenCode names it `tool`. Same question.
  const name = text(data.name) ?? text(data.tool);
  const dataType = String(data.type ?? "");
  const title = source.title ?? "";
  const path = readPath(data);
  const file = path ? basename(path) : undefined;

  // Codex names an MCP call's server and tool on the item itself. Ahead of the
  // name branch: its `tool` field would otherwise read as OpenCode's tool name.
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

  // Codex- and OpenCode-shaped items, identified by their item type.
  const rawInput = { ...objectValue(objectValue(data.update).rawInput), ...objectValue(data.rawInput) };
  const rawOutput = { ...objectValue(objectValue(data.update).rawOutput), ...objectValue(data.rawOutput) };
  const acpCommand = text(data.command)
    ?? text(rawInput.command)
    ?? text(rawInput.commandLine)
    ?? text(rawInput.CommandLine)
    ?? text(rawOutput.commandLine);
  // Some agents only say which tool ran in the title. A real command keeps its text.
  const titled = titledTool(title);
  if (titled && !acpCommand) {
    const facet = titledFacet(titled, file, rawInput, data);
    if (facet) return facet;
  }
  const titledFile = /^File (\S.*)$/.exec(title)?.[1];
  const created = data.kind === "edit" && isCreation(data);
  if (created) {
    return { verb: "edit", glyph: "file-plus", doing: "Creating", done: "Created", target: fileChangeTarget(file ?? (titledFile && basename(titledFile)), data) };
  }
  if (source.surface === "diff" || dataType.includes("patch") || dataType.includes("fileChange")) {
    return { verb: "edit", glyph: "pencil", doing: "Editing", done: "Edited", target: fileChangeTarget(file ?? (titledFile && basename(titledFile)), data) };
  }
  if (dataType === "readFile" || (/^read /i.test(title) && !acpCommand && data.kind !== "execute")) {
    const named = file ?? (title.replace(/^read /i, "") || undefined);
    return { verb: "read", glyph: "file", doing: "Reading", done: "Read", target: named ?? "file" };
  }
  if (dataType === "commandExecution" || acpCommand) {
    const command = acpCommand ?? (title ? unticked(title) : undefined);
    // An ACP title is intent only when it says something the command does not;
    // a Codex title is the command again.
    const intent = data.kind === "execute" && title && unticked(title) !== command && !titled && !GENERIC_COMMAND_TITLE.test(title) ? title : undefined;
    return shellFacet(command, "command", intent);
  }
  if (dataType === "webSearch") {
    return { verb: "search", glyph: "globe", doing: "Searching the web", done: "Searched the web", target: title || undefined };
  }
  // ACP-shaped items, identified by the category the protocol itself names.
  const acp = ACP_TOOL_KINDS[String(data.kind ?? "")];
  if (acp) {
    // An `execute` with a command was read above; this one only has its title.
    if (acp.verb === "run") return shellFacet(title && !GENERIC_COMMAND_TITLE.test(title) ? unticked(title) : undefined, "command");
    const pattern = acp.verb === "search" ? searchedFor(rawInput) : undefined;
    if (pattern) return { ...acp, target: data.kind === "search" ? `“${pattern}”` : pattern };
    if (file && acp.verb !== "search") return { ...acp, target: file };
    // A title that already is a sentence would stutter behind the verb.
    if (ACTION_TITLE.test(title)) return { ...acp, doing: title, done: title };
    return { ...acp, target: (titledFile && basename(titledFile)) ?? file ?? (title || undefined) };
  }
  // Provider-neutral fallback: preserve the action wording, with an explicit
  // state cue that does not depend on the tense chosen by the provider.
  const action = text(title)?.trim();
  if (action) return { verb: "tool", glyph: "wrench", doing: `Running: ${action}`, done: `Finished: ${action}` };
  return { verb: "tool", glyph: "wrench", doing: "Using a tool", done: "Used a tool", pendingIdentity: true };
}

/** Background tasks report their own liveness; ordinary calls are turn-scoped. */
export function isToolLive(call: ToolCallDisplay, turnActive: boolean, runtimeActive = true): boolean {
  return runtimeActive && call.status === "running" && (turnActive || call.background === true);
}
