# ACP agents start while you type, if you say so

Branch: `perf/acp-opt-in-prewarm`

A new Antigravity chat spends about 1.7 s in `session/new` and about 0.5 s
spawning the agent before Bridge can send the first prompt. Claude already
avoids this by starting its harness while the person types (`chat_prewarm`).
ACP agents were left out on purpose: Antigravity writes a conversation to its
own history on `session/new`, so every draft the person abandons would leave
an empty conversation behind. This makes the warm start a choice the person
makes per agent, asked once.

## Expectations

- E1. A new app preference, `warmStart`, maps an agent id to on or off. A
  missing id means the person has not been asked. A chat's `settings_change`
  cannot read or change it.
- E2. A prewarm for a registry ACP agent is skipped with `not_opted_in`
  unless `warmStart` has that agent on. Codex and OpenCode are still skipped
  with `not_claude`. Claude needs no opt-in and is unchanged.
- E3. With it on, a draft on the agent spawns it and opens its session
  (`initialize`, `session/new`, model and thinking level) before Send, and
  the chat Send creates adopts that process when the launch matches.
- E4. What the agent says before adoption (its command list, its config
  options) reaches the chat after adoption, in order. A warm Claude process
  still drops every line before adoption.
- E5. The ACP fingerprint covers the executable and its version, the working
  folder, the model, the thinking level, the account, Bridge's MCP servers and
  the opening instructions. Any difference stops the warm process and the chat
  launches cold.
- E6. Turning an agent off stops its warm process at once.
- E7. The first time a new-chat draft is on a registry ACP agent with no
  choice saved, the app asks once: what a warm start does, about how much it
  saves, and what it costs (an empty conversation in the agent's own history
  for each draft that is never sent). "Start while I type" and "Don't" each
  save the choice. Closing the dialog saves nothing and does not ask again
  until the app restarts.
- E8. Each installed registry agent in Settings has a switch for the same
  preference, so the choice can be changed later.
- E9. Measured live on `antigravity-acp` through bridged: time from Send to
  first output, warm against cold, several runs each.

## Not covered

- Built-in ACP harnesses (Grok, Cursor, Pi) keep cold launches.
- Bridge does not delete the empty conversations an abandoned warm start
  leaves in the agent's history. They belong to the agent's own store.
