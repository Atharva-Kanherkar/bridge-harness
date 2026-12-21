// Codex `PreToolUse` hook for team rules: `commit-check.sh` runs this with
// the hook's JSON on stdin when the chat has team rules and the command could
// commit or open a pull request. The decision is the sidecar's own
// (`commit-rules.mjs`): pause the first commit a rule covers, note later ones.
// Prints Codex's hook JSON, or nothing to let the command run. Always exits 0:
// a failure here never blocks a command.

import { pathToFileURL } from "node:url";

import { checkWithFile } from "./commit-rules.mjs";

/** Codex's hook output for one hook input, or "" to let the command run. */
export async function codexHookOutput(raw, env = process.env, options = {}) {
  let input;
  try {
    input = JSON.parse(raw);
  } catch {
    return "";
  }
  if (input?.tool_name !== "Bash") return "";
  const verdict = await checkWithFile({ command: input.tool_input?.command, cwd: input.cwd, rulesPath: env.BRIDGE_COMMIT_RULES, ...options });
  if (!verdict) return "";
  if (verdict.action === "pause") {
    return JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: verdict.text } });
  }
  return JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: verdict.text } });
}

async function main() {
  let raw = "";
  for await (const chunk of process.stdin) raw += chunk;
  try {
    process.stdout.write(await codexHookOutput(raw));
  } catch (error) {
    process.stderr.write(`[bridge] team rules not checked: ${error?.message ?? error}\n`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
