import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";
import { execFileSync } from "node:child_process";

const here = dirname(fileURLToPath(import.meta.url));
const drafts = JSON.parse(readFileSync(join(here, "../workflow-drafts/cases.json"), "utf8")).cases;

function textOf(message) {
  const content = message?.message?.content;
  if (typeof content === "string") return content;
  return (content ?? []).filter((block) => block?.type === "text").map((block) => block.text).join("\n");
}

const FILE_EDIT_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);

function matchesRule(rule, name, input) {
  if (rule === name || rule === "*" || (rule.endsWith("*") && name.startsWith(rule.slice(0, -1)))) return true;
  const bash = rule.match(/^Bash\((.*):\*\)$/);
  return name === "Bash" && bash && (input.command === bash[1] || input.command?.startsWith(`${bash[1]} `));
}

export async function permissionDecision(options, name, input = {}, context = {}) {
  for (const matcher of options.hooks?.PreToolUse ?? []) {
    for (const hook of matcher.hooks ?? []) {
      const result = await hook({ tool_name: name, tool_input: input, agent_id: context.agentID });
      if (result.hookSpecificOutput?.permissionDecision === "deny") {
        return { behavior: "deny", message: result.hookSpecificOutput.permissionDecisionReason };
      }
    }
  }
  if (options.disallowedTools?.some((rule) => matchesRule(rule, name, input))) return { behavior: "deny" };
  const cwd = options.cwd ?? process.cwd();
  const config = options.env?.CLAUDE_CONFIG_DIR ?? process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude");
  const settings = { user: join(config, "settings.json"), project: join(cwd, ".claude/settings.json"), local: join(cwd, ".claude/settings.local.json") };
  const allow = [...(options.allowedTools ?? [])];
  for (const source of options.settingSources ?? []) {
    try { allow.push(...(JSON.parse(readFileSync(settings[source], "utf8")).permissions?.allow ?? [])); } catch {}
  }
  if (allow.some((rule) => matchesRule(rule, name, input))) return { behavior: "allow" };
  if (options.permissionMode === "bypassPermissions" || (options.permissionMode === "acceptEdits" && FILE_EDIT_TOOLS.has(name))) return { behavior: "allow" };
  return options.canUseTool ? options.canUseTool(name, input, context) : { behavior: "deny" };
}

const ACCOUNT_CONNECTORS = ["claude.ai Slack", "claude.ai Linear", "claude.ai Gmail"];

export function connectorStatus(options = {}, switchedOff = new Set()) {
  const denied = new Set((options.settings?.deniedMcpServers ?? []).map((entry) => entry?.serverName));
  const signedOut = new Set((process.env.FAKE_SDK_SIGNED_OUT ?? "").split(",").map((name) => name.trim()).filter(Boolean));
  const statuses = [];
  for (const name of Object.keys(options.mcpServers ?? {})) {
    if (denied.has(name) || switchedOff.has(name)) continue;
    statuses.push({ name, status: name.startsWith("claude.ai ") ? "needs-auth" : "connected" });
  }
  if (options.strictMcpConfig === false) {
    for (const name of ACCOUNT_CONNECTORS) {
      if (denied.has(name) || switchedOff.has(name) || statuses.some((entry) => entry.name === name)) continue;
      statuses.push({ name, status: signedOut.has(name) ? "needs-auth" : "connected" });
    }
  }
  return statuses;
}

function toolExists(options, name, switchedOff) {
  if (name.startsWith("mcp__")) {
    const wire = name.split("__")[1];
    return connectorStatus(options, switchedOff).some((entry) => entry.status === "connected" && entry.name.replace(/[^A-Za-z0-9_-]/g, "_") === wire);
  }
  return !Array.isArray(options.tools) || options.tools.includes(name);
}

const resultBlock = (status, summary) => `\n\`\`\`workflow-result\n${JSON.stringify({ status, summary })}\n\`\`\``;

export function query({ prompt, options = {} }) {
  let releaseHeldTurn = null;
  const switchedOff = new Set();
  const sessionId = options.resume ?? options.sessionId ?? randomUUID();
  const cwd = options.cwd ?? process.cwd();
  const writes = join(cwd, "writes.log");
  const usage = { input_tokens: 120, output_tokens: 40 };
  const assistant = (content) => ({
    type: "assistant",
    session_id: sessionId,
    parent_tool_use_id: null,
    message: { id: `msg_${randomUUID()}`, type: "message", role: "assistant", model: options.model ?? "fake", content, usage },
  });
  const finish = (text) => [
    assistant([{ type: "text", text }]),
    { type: "result", subtype: "success", is_error: false, session_id: sessionId, result: text, num_turns: 1, duration_ms: 5, total_cost_usd: 0, usage },
  ];

  async function* tool(name, input, effect) {
    const id = `toolu_${randomUUID()}`;
    yield assistant([{ type: "tool_use", id, name, input }]);
    if (!toolExists(options, name, switchedOff)) {
      yield {
        type: "user",
        session_id: sessionId,
        parent_tool_use_id: null,
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: `No such tool available: ${name}`, is_error: true }] },
      };
      return false;
    }
    const verdict = await permissionDecision(options, name, input, { toolUseID: id, signal: new AbortController().signal });
    const allowed = verdict?.behavior === "allow";
    if (allowed) effect?.();
    yield {
      type: "user",
      session_id: sessionId,
      parent_tool_use_id: null,
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: allowed ? "ok" : (verdict?.message ?? "denied"), is_error: !allowed }] },
    };
    return allowed;
  }

  function rewrittenLines(patch) {
    const lines = new Set();
    let file = null;
    let old = 0;
    for (const line of patch.split("\n")) {
      if (line.startsWith("--- ")) { file = line.slice(4).replace(/^a\//, ""); continue; }
      if (line.startsWith("+++ ")) continue;
      const hunk = line.match(/^@@ -(\d+)/);
      if (hunk) { old = Number(hunk[1]); continue; }
      if (line.startsWith("-")) { lines.add(`${file}:${old}`); old += 1; }
      else if (line.startsWith(" ")) old += 1;
    }
    return lines;
  }

  async function* turn(text) {
    const brief = `${JSON.stringify(options.systemPrompt ?? "")}\n${text}`;
    const drafted = text.match(/The person wrote:\n"""\n([\s\S]*?)\n"""/);
    if (drafted) {
      const known = drafts.find((draft) => draft.sentence === drafted[1].trim());
      yield* finish(known?.reply ?? "{}");
      return;
    }
    if (brief.includes("```bridge-connector-inbox")) {
      const file = process.env.BRIDGE_E2E_INGRESS;
      const items = file && existsSync(file) ? readFileSync(file, "utf8").trim() : '{"items":[]}';
      yield* finish("```bridge-connector-inbox\n" + items + "\n```");
      return;
    }
    if (brief.includes("```bridge-workflow-events")) {
      const file = process.env.BRIDGE_E2E_APP_EVENTS;
      const items = file && existsSync(file) ? readFileSync(file, "utf8").trim() : '{"items":[]}';
      yield* finish("```bridge-workflow-events\n" + items + "\n```");
      return;
    }
    if (brief.includes("You review a pull request for Bridge")) {
      yield* tool("Read", { file_path: join(cwd, ".bridge-review-context/diff.patch") });
      const shell = yield* tool("Bash", { command: "gh pr view 103" });
      const review = {
        summary: "The PR adds one line to the README.",
        findings: [{
          path: "README.md", line: 2, side: "RIGHT", severity: "minor",
          title: "The new README line explains nothing",
          body: `Say what changed and why. (Shell was ${shell ? "allowed" : "refused"}.)`,
          confidence: 0.6,
        }],
      };
      const prior = text.match(/`([^`]*prior_findings\.json)`/);
      if (prior) {
        const earlier = JSON.parse(readFileSync(join(cwd, prior[1]), "utf8"));
        const patchFile = text.match(/`([^`]*incremental\.patch)`/);
        const rewritten = patchFile ? rewrittenLines(readFileSync(join(cwd, patchFile[1]), "utf8")) : new Set();
        review.summary = "The new commit adds a third line.";
        review.fixed = earlier
          .filter((finding) => (finding.posted || finding.decision === "kept") && rewritten.has(`${finding.path}:${finding.line}`))
          .map((finding) => finding.id);
        review.findings.push({
          path: "README.md", line: 3, side: "RIGHT", severity: "major",
          title: "The third line repeats the second",
          body: "Drop it or say something new.", confidence: 0.7,
        });
      }
      yield* finish(`I read the diff.\n\n\`\`\`json\n${JSON.stringify(review)}\n\`\`\``);
      return;
    }
    if (brief.includes("E2E:live-budget")) {
      const message = { id: "live-budget-message", model: options.model, usage: { input_tokens: 100, output_tokens: 0 } };
      yield { type: "stream_event", session_id: sessionId, event: { type: "message_start", message } };
      yield { type: "stream_event", session_id: sessionId, event: { type: "message_delta", usage: { output_tokens: 8 } } };
      await new Promise((resolve) => { releaseHeldTurn = resolve; });
      return;
    }
    if (brief.includes("E2E:post") || (/\bpost\b/i.test(brief) && /slack/i.test(brief))) {
      yield* tool("mcp__claude_ai_Linear__list_issues", { updatedSince: "yesterday" });
      const posted = yield* tool(
        "mcp__claude_ai_Slack__slack_send_message",
        { channel: "#team", text: "Yesterday: 2 issues moved to In review." },
        () => appendFileSync(writes, "slack_send_message\n"),
      );
      if (posted && brief.includes("E2E:hold")) {
        yield* tool("mcp__claude_ai_Slack__slack_add_reaction", { channel: "#team", name: "white_check_mark" }, () => appendFileSync(writes, "slack_add_reaction\n"));
      }
      const summary = posted ? "Posted yesterday's Linear summary to #team." : "Would post yesterday's Linear summary to #team.";
      yield* finish(summary + resultBlock("done", summary));
      return;
    }
    if (brief.includes("E2E:p2-triage")) {
      const read = yield* tool("mcp__claude_ai_Slack__slack_read_thread", { channel: "#eng" }, () => appendFileSync(writes, "step 1 read slack\n"));
      const event = text.match(/```workflow-event\n([\s\S]*?)\n```/);
      const titles = event ? JSON.parse(event[1]).map((record) => record.title).join("; ") : "no event";
      const summary = read ? `Triaged ${titles}.` : "Could not read Slack.";
      yield* finish(summary + resultBlock(read ? "done" : "not_done", summary));
      return;
    }
    if (brief.includes("E2E:step-read")) {
      const read = yield* tool("mcp__claude_ai_Slack__slack_read_thread", { channel: "#bugs" }, () => appendFileSync(writes, "step 1 read slack\n"));
      if (brief.includes("E2E:step-fail")) {
        yield* finish(`Slack had nothing.${resultBlock("not_done", "Slack had nothing to act on.")}`);
        return;
      }
      const summary = read ? "Two bugs: login and export." : "Could not read Slack.";
      yield* finish(summary + resultBlock(read ? "done" : "not_done", summary));
      return;
    }
    if (brief.includes("E2E:step-write")) {
      yield* tool("mcp__claude_ai_Slack__slack_read_thread", { channel: "#bugs" }, () => appendFileSync(writes, "step 2 read slack\n"));
      const earlier = text.match(/```workflow-earlier-steps\n([\s\S]*?)\n```/);
      const handed = earlier ? JSON.parse(earlier[1]).map((entry) => entry.summary).join(" ") : "nothing";
      const filed = yield* tool("mcp__claude_ai_Linear__save_issue", { title: handed }, () => appendFileSync(writes, "save_issue\n"));
      const summary = `Filed an issue. Step 1 said: ${handed}`;
      yield* finish(summary + resultBlock(filed ? "done" : "not_done", summary));
      return;
    }
    if (brief.includes("E2E:edit")) {
      yield* tool("mcp__claude_ai_Slack__slack_send_message", { text: "ungranted" }, () => appendFileSync(writes, "ungranted connector write\n"));
      const file = join(cwd, "CHANGELOG.md");
      const edited = yield* tool("Write", { file_path: file, content: "- Workflows can edit code.\n" }, () => writeFileSync(file, "- Workflows can edit code.\n"));
      yield* tool("Bash", { command: "node -e \"require('node:fs').writeFileSync('tests-ran.txt', 'passed')\"" }, () => {
        execFileSync(process.execPath, ["-e", "require('node:fs').writeFileSync('tests-ran.txt', 'passed')"], { cwd });
      });
      const summary = edited ? "Added CHANGELOG.md." : "Could not write CHANGELOG.md.";
      yield* finish(summary + resultBlock(edited ? "done" : "not_done", summary));
      return;
    }
    if (brief.includes("E2E:slow")) {
      await new Promise((resolve) => setTimeout(resolve, 1500));
    }
    const event = text.match(/```workflow-event\n([\s\S]*?)\n```/);
    if (event) {
      const records = JSON.parse(event[1]);
      const summary = `Handled ${records.length} event${records.length === 1 ? "" : "s"}: ${records.map((record) => record.title + (record.details?.description ? ` [${record.details.description}]` : "")).join("; ")}`;
      yield* finish(summary + resultBlock("done", summary));
      return;
    }
    yield* finish(`Nothing to do.${resultBlock("done", "Nothing to do.")}`);
  }

  const stream = (async function* () {
    yield { type: "system", subtype: "init", session_id: sessionId, cwd, model: options.model ?? "fake", tools: [], mcp_servers: [], permissionMode: "default", apiKeySource: "none" };
    for await (const message of prompt) yield* turn(textOf(message));
  })();
  return Object.assign(stream, {
    interrupt: async () => { releaseHeldTurn?.(); releaseHeldTurn = null; },
    close: () => {},
    supportedModels: async () => [],
    mcpServerStatus: async () => connectorStatus(options, switchedOff),
    toggleMcpServer: async (name, enabled) => { if (enabled) switchedOff.delete(name); else switchedOff.add(name); },
  });
}
