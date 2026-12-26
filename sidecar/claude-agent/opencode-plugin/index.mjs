// OpenCode 1.x plugin for team rules. Bridge adds it to a chat's inline
// config; OpenCode calls every export of a plugin module, so this file
// exports the plugin and nothing else. It sits in its own package because
// OpenCode also loads the `main` of the nearest package.json, and the
// sidecar's own `main` is the Claude sidecar, which exits outside it. Throwing from `tool.execute.before`
// stops the shell command and hands the agent the message: the pause. The
// decision is the sidecar's own (`commit-rules.mjs`). OpenCode has no channel
// for a note, so a commit for a rule already paused for runs silently.

import { checkWithFile } from "../commit-rules.mjs";

export const BridgeTeamRules = async ({ directory } = {}) => ({
  "tool.execute.before": async (input, output) => {
    if (input?.tool !== "bash") return;
    let verdict = null;
    try {
      verdict = await checkWithFile({
        command: output?.args?.command,
        cwd: output?.args?.workdir ?? directory ?? process.cwd(),
        rulesPath: process.env.BRIDGE_COMMIT_RULES,
      });
    } catch (error) {
      process.stderr.write(`[bridge] team rules not checked: ${error?.message ?? error}\n`);
      return;
    }
    if (verdict?.action === "pause") throw new Error(verdict.text);
  },
});
