# Test contract: team rules at the right moment, PR 1 of 3 (#1483 Part A)

Branch `feat/team-rule-reminders`. Plan note:
`bridge://p/01a29269-11f9-7c62-9cf7-0cbc262a3689`.

Already shipped by the playbooks PRs and not retested here except where a line
changes: every rule kind reaches the packet's "Team rules" section, Required
first, org before team, never cut by the personal cap (A1, A5), and members get
403 writing a team or org rule (A2).

This PR adds the two later moments a team rule reaches the agent:

- **A3, turn start.** Before Bridge sends a turn, it looks at the paths this
  chat's own finished turns changed. A team or org rule with `path_globs` that
  match one of them is sent again in the turn's trusted application context,
  once per rule per chat.
- **A4, commit and PR commands, paused once.** When the agent runs `git
  commit` or `gh pr create` and the files that command carries are covered by
  a team rule it has not been paused for yet, Bridge stops that command once,
  before it runs, and hands the agent the rules. The retry goes through. A
  later commit that touches the same rule's files gets the rules as a plain
  note, without a pause, where the harness can carry one. Claude (sidecar
  hook), Codex (a Codex `PreToolUse` hook) and OpenCode 1.x (a plugin). The
  pause lasts while the agent's process runs: a relaunched chat may pause once
  more.

Out of scope: OpenCode 2.x (its plugin API changed and a plugin passed through
any config route does not load; it keeps A3 only), ACP agents (A3 only),
blocking a commit more than once per rule, personal code rules (they stay
packet-only), shared skills (PR 2 and 3).

## Behavior

### Glob matching (one rule set, two languages)

- A glob is matched as `crate::policy::glob_matches` already matches review
  rules: split on `/`; `**` is a whole segment and spans any number of
  segments, including none; `*` and `?` stay inside one segment. A leading
  `./` and surrounding spaces are ignored.
- A glob with no `/` matches a file of that name in any folder (`*.tsx`
  matches `src/app/a.tsx`), as `.gitignore` reads it.
- `testing/fixtures/taste-rule-globs.json` lists cases (`glob`, `path`,
  `matches`). Rust (`chat_rules`) and Node (the sidecar) both run every case,
  so the two matchers cannot drift.

### Turn-start reminder (core, every harness with trusted turn context)

- Candidates: the chat's team and org rules (`chat_rules::team_for_chat`) that
  have at least one glob and have not been reminded in this chat.
- With no candidates, nothing else runs: no git command, no text.
- Changed paths: the union of the paths each finished turn of this chat
  recorded (`chat_changes`, the snapshot chain's `End` records). Not the whole
  checkout's `git status`: another chat's or the person's own edits do not
  count.
- A candidate is reminded when any of its globs matches any changed path.
- Text, in the trusted application context (never in the person's message):
  a heading, then each rule as its packet line (`chat_rules::team_line`).
  The heading says the chat's changes touch files these team rules cover and
  to check the changes against them before committing or opening a PR.
- At most 8 rules and 2,000 characters a turn. Rules past that stay owed and
  go out on a later turn.
- Recorded in a new table `team_rule_reminders (session_id, record_id,
  reminded_at)`, migration 146, only after the provider took the turn. A send
  that failed reminds again next time. Survives an app restart. Rows go when
  the session is deleted.
- A rule without globs is never reminded here (it was in the start packet).
- A runtime that does not support trusted turn context gets no reminder and
  records nothing.

### Packet wording

- `TEAM_HEADING` adds: "Before you commit or open a PR, check your changes
  against them."
- The left-out line is unchanged: `memory_search` does not search taste rules, so it cannot point there.

### Commit and PR check (all three harnesses share `commit-rules.mjs`)

- Core hands each runtime the chat's team and org rules that have globs before
  a turn (`AdapterRuntime::set_commit_rules`, `{ id, line, globs }` each).
  Claude gets them as a `commit_rules` frame, only when the list changed.
  Codex and OpenCode get them as a file, `<data dir>/commit-rules/<session
  id>.json`, written only when the list changed, removed when it is empty and
  when the runtime stops. The hook finds the file through the
  `BRIDGE_COMMIT_RULES` variable on the harness process.
- Which command: `git commit` (also `git -C <dir> commit`, after `cd`) or `gh
  pr create`, including inside `&&`, `;` and `|` chains. Anything else, and
  any tool but the shell, passes untouched.
- Which files:
  - `git commit`: files changed against `HEAD`, plus untracked files, in the
    command's folder;
  - `gh pr create`: files changed since the merge base with `origin/HEAD`
    (falling back to `origin/main`, then `main`);
  - plus any path written in the command itself (`printf ... > src/api/a.ts
    && git add src/api/a.ts && git commit`), because a command that writes a
    file and commits it in one go has nothing on disk when the check runs.
- Decision:
  - a rule covering one of those files that this process has not paused for:
    **pause**. The command does not run. The agent gets "Bridge paused this
    commit once, before it ran. This is not an error..." with the rules'
    lines, and the rules are marked paused.
  - every covering rule already paused: **note**. The command runs, and the
    agent gets the rules as context (Claude and Codex; OpenCode has no
    channel for it and stays silent).
  - nothing covers: pass untouched.
- At most 8 rules and 2,000 characters in one pause or note. Rules past the
  cap are not marked paused, so a later commit pauses for them.
- Never fails closed: no rules file, a bad file, git failing or timing out
  (3 s), or any error in the hook means the command passes untouched.
- Claude: `{ continue: true, hookSpecificOutput: { hookEventName: "PreToolUse",
  permissionDecision: "deny", permissionDecisionReason } }` to pause,
  `additionalContext` for a note.
- Codex: the chat's app-server starts with `features.hooks=true` and one
  `hooks.PreToolUse` entry (matcher `Bash`) running `/bin/sh
  <sidecar>/commit-check.sh`. The shell script exits at once when the rules
  file is missing or empty, and when the command mentions neither `commit` nor
  `pr create`; otherwise it runs `commit-check.mjs` with the node Bridge
  uses for Claude (`BRIDGE_COMMIT_NODE`). Output is Codex's `PreToolUse`
  JSON: `permissionDecision: "deny"` with a reason to pause,
  `additionalContext` for a note.
- Codex trust: Codex skips a hook until the person's Codex config trusts it.
  The first time a Codex chat on this Mac has team rules, Bridge marks
  `<data dir>/commit-rules/codex-trust-wanted`. Every later Codex chat launch
  with that mark asks its app-server `hooks/list` before the thread starts
  and, when Bridge's hook is not trusted, writes its hash with
  `config/value/write` (`hooks.state."<key>".trusted_hash`). The chat in which
  rules first appear keeps A3 only until it relaunches: trust written after a
  thread starts is not picked up (found live).
- OpenCode 1.x: a chat's inline config gets `plugin:
  ["file://<sidecar>/opencode-commit-plugin.mjs"]`. Its `tool.execute.before`
  throws the pause text for `bash`. OpenCode 2.x gets no plugin.
- Docs: `docs/team-rules.md` says what Bridge adds to the Codex config, and
  why.

## Tests

### Rust (`bridge-core`)

- `chat_rules` glob fixture: every case in the shared fixture.
- Reminder selection:
  - a rule matching a changed path is reminded; one that does not is not;
  - a rule without globs is never reminded;
  - a rule reminded once is not reminded again in that chat, and is in
    another chat;
  - a personal code rule is never reminded;
  - the 8-rule and 2,000-character caps leave the rest owed;
  - with no candidates, the changed-paths reader is not called.
- `chat_changes::touched_paths`: the union of finished turns' paths; empty
  for a chat with no snapshots or a folder that is not a repository.
- Delivery (`live_turn`): the reminder rides in the application context of a
  delivered turn and is recorded; a failed send records nothing; a runtime
  without trusted context gets none.
- Migration 146 creates the table and the delete trigger; the schema test
  passes.
- The packet heading carries the new sentence.
- Claude: the `commit_rules` frame is written once for an unchanged list and
  again when it changes.
- Codex: a chat's overrides carry `features.hooks=true` and the hook, a worker's
  do not; the hook's TOML value quotes the script path; `hooks/list` output
  picks out Bridge's hook and says whether to write trust; the rules file is
  written when the list changes and removed when empty.
- OpenCode: a 1.x chat's config carries the plugin; a 2.x chat's does not.

### Sidecar (`node --test`)

- The glob fixture.
- Decision: a covering rule pauses once, then notes; a second rule on the same
  commit pauses for itself only; caps leave the rest unpaused; a path written
  in the command counts; no match passes.
- Claude hook: pause returns `permissionDecision: "deny"`; the retry returns
  `additionalContext`; `git status`, `ls` and a non-Bash tool pass; no rules,
  no match and a git failure pass.
- `commit-check.mjs`: Codex hook JSON in, deny JSON out once, then a note; no
  rules file or a bad one passes with no output.
- The OpenCode plugin: throws once for a covered commit, then passes.
- `buildOptions` adds the hook for a chat and not for a briefing.

### Live

- Through Bridge, on a scratch repository with a team rule on `src/api/**`
  ("exported functions carry a JSDoc comment starting with `@team`"), ask each
  agent to add `src/api/user.ts` and commit it:
  - Claude: the first commit is paused, the committed file follows the rule.
  - Codex (pinned 0.159.2): the same, after Bridge wrote the trust line; the
    person's Codex config gains only that line.
  - OpenCode 1.18.32: the same.
- A second commit touching the same rule's files is not paused.

Not run here: mutation testing (the user asked not to run it unless asked).
