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
- **A4, Claude's commit and PR commands.** When Claude runs `git commit` or
  `gh pr create`, a `PreToolUse` hook adds the rules whose globs match the
  files that command would carry, as `additionalContext`. It never denies.

Out of scope: a commit hook for Codex, OpenCode and ACP agents (they have no
pre-tool hook Bridge drives; they get A3 only), blocking or failing a commit or
PR, personal code rules (they stay packet-only), shared skills (PR 2 and 3).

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

### Claude commit and PR hook (sidecar)

- Core sends the chat's team and org rules that have globs to the Claude
  sidecar as a `commit_rules` frame `{ rules: [{ id, line, globs }] }` before
  a turn, only when the list changed since the last frame. Other adapters
  ignore it.
- A `PreToolUse` hook on `Bash`, for a top-level chat (not a briefing or a
  workflow run):
  - Fires when the command contains `git commit` (also `git -C <dir> commit`)
    or `gh pr create`, including inside `&&` or `;` chains.
  - `git commit`: files changed against `HEAD` plus untracked files, in the
    hook's working folder.
  - `gh pr create`: files changed since the merge base with `origin/HEAD`
    (falling back to `origin/main`, then `main`), plus uncommitted and
    untracked files.
  - Returns `{ continue: true, hookSpecificOutput: { hookEventName:
    "PreToolUse", additionalContext } }` with the matched rules' lines. No
    match, no rules, git failing or timing out (3 s): `{ continue: true }`.
  - Never returns `permissionDecision`.
  - Any other command, and any other tool: `{ continue: true }`.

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

### Sidecar (`node --test`)

- The glob fixture.
- The hook: `git commit -m x` with a matching changed file adds context;
  `git add -A && git commit` too; `gh pr create` uses the merge-base diff;
  `git status`, `ls` and a non-Bash tool get `{ continue: true }`; no rules,
  no match and a git failure get `{ continue: true }`; the hook never denies.
- `buildOptions` adds the hook for a chat and not for a briefing.

### Live

- A Claude chat on a scratch repository with a team rule on `src/**/*.ts`:
  editing `src/a.ts` in turn 1 reminds the rule at turn 2 and not at turn 3;
  `git commit` shows the rule as hook context and the commit goes through.
- A Codex chat: the turn-start reminder only.

Not run here: mutation testing (the user asked not to run it unless asked).
