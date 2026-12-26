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
  pr create`, including inside `&&`, `||`, `;`, `|` and newline chains.
  Quoted text, heredoc bodies, here-strings and comments are data, never a
  command (`cat <<'EOF'` with a line `git commit -m example` commits nothing).
  Anything else, and any tool but the shell, passes untouched.
- Which files:
  - `git commit`: what the index holds (`git diff --cached --name-only
    --no-renames`, both sides of a move); with `-a`/`--all`, also tracked
    changes against `HEAD`; with pathspecs, the changes under them and the
    paths themselves. An unstaged change the commit does not take never
    counts;
  - plus, for each `git add` earlier in the same command: the changes and
    new files under its pathspecs and the paths themselves (`-A`, `--all`
    with no pathspec: every change and new file; `-u`: tracked changes
    only), and the files the command writes before it (`>`, `>>` targets,
    `tee`, `touch`, the target of `cp`/`mv`) when that `git add` covers them,
    because a command that writes a file and commits it in one go has
    nothing on disk when the check runs;
  - `gh pr create`: files changed since the merge base with `--base`/`-B`
    (`origin/<base>`, then `<base>`) when given, else `origin/HEAD`,
    `origin/main`, `main`; up to `--head`/`-H` when it is a local ref, else
    `HEAD`.
- Decision:
  - a rule covering one of those files that this process has not paused for:
    **pause**. The command does not run. The agent gets "Bridge paused this
    commit once, before it ran. This is not an error..." with the rules'
    lines, and the rules are marked paused.
  - every covering rule already paused: **note**. The command runs, and the
    agent gets the rules as context (Claude and Codex; OpenCode has no
    channel for it and stays silent).
  - nothing covers: pass untouched.
- At most 8 rules and 2,000 characters in one pause or note. A pause marks
  every covering rule it found as paused, shown or not, so the retry of the
  same command is never paused again; the retry's note shows first the rules
  the pause left out.
- Codex and OpenCode keep `{ paused, shown }` in `<rules file>.paused`. The
  read, the decision and the update run under `<rules file>.lock` (created
  exclusively, waited for up to 2 s, taken over when older than 10 s), so two
  hooks at once never both pause for one rule or drop each other's ids. A
  lock not won in time lets the command pass untouched. The git reads run
  before the lock.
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
- Which chats get the hook: before core launches a Codex or OpenCode chat, it
  resolves that chat's rules now (signed-in account, team membership, rule
  sync, the chat's repository, and the "Use in new chats" setting) and writes
  or removes the chat's rules file. The adapter adds the hook or plugin only
  when that file has rules. No Mac-wide mark: a later account or chat with no
  rules gets no hook, no `features.hooks` and no Codex config write. Rules
  that go away during a chat empty the file, so the hook passes everything
  until the chat relaunches.
- Codex trust: Codex skips a hook until the person's Codex config trusts it.
  A launch with the hook asks its app-server `hooks/list` before the thread
  starts and, when Bridge's hook is not trusted, writes its hash with
  `config/value/write` (`hooks.state."<key>".trusted_hash`). Bridge's hook is
  the entry with event `preToolUse`, source `sessionFlags`, a key under
  `/<session-flags>/`, matcher `Bash` when listed, and Bridge's command. A user
  hook with the same command is never trusted by Bridge. More than one such
  entry: no write. Trust written after a thread starts is not picked up
  (found live).
- Codex fallback: when the handshake of a launch with the hook fails, or
  `hooks/list` or the trust write fails, Codex starts again with no hook: no
  overrides, no rules variable, no rules file kept. Later launches in this
  run skip the hook only when that hookless start worked.
- Leftovers: core's start removes every file under `<data dir>/commit-rules/`
  (rules, `.paused`, `.lock`, temporary files), since no harness process of
  an earlier run is alive. A crash during an incognito chat leaves none of
  its rules behind.
- OpenCode 1.x: a chat's inline config gets `plugin:
  ["file://<sidecar>/opencode-plugin/index.mjs"]`. Its `tool.execute.before`
  throws the pause text for `bash`. OpenCode 2.x gets no plugin.
- Docs: `docs/team-rules.md` says what Bridge adds to the Codex config, and
  why.

### Review fixes (Dec 21) that touch the turn-start reminder

- Eligibility: with the account's "Use in new chats" setting off, the chat
  gets no reminder and no commit rules, and a runtime that had rules gets an
  empty list (Claude's frame, Codex's and OpenCode's file removed).
- A reminder recorded at a send is undone when Codex rejects that
  `turn/start` afterwards (a JSON-RPC error to the turn-start request), so the
  retry still carries it. `turn.started` for the chat settles it.
- A queued follow-up delivered while this chat's end-of-turn snapshot is
  still being written waits for it, up to 3 s, before reading the chat's
  changed paths, so a queued "commit this" is reminded of the edit it follows.
  A message the person sends does not wait: it is matched without the late
  snapshot, and the next turn carries the reminder.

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
- Eligibility: with account injection off, `read` gives no candidates and no
  commit rules; a runtime that had rules is sent an empty list.
- A Codex turn-start rejection after a successful send undoes the reminder;
  the retry carries it; `turn.started` keeps it recorded.
- `chat_changes`: a pending End snapshot is waited for (bounded) by a queued
  follow-up, which sees the edit, and not by a sent message.
- Launch: the chat's rules file is written before a Codex or OpenCode launch
  from the chat's current rules and removed when it has none (team account,
  then a personal one, then injection off).
- Codex trust: Bridge's hook is picked by source, key, event, matcher and
  command, in either order with a user hook of the same command; two
  candidates write nothing.
- Codex fallback (stand-in app-server): a handshake that fails with the hook,
  and a `hooks/list` error, each start a hookless process; the runtime keeps no
  rules file; the next launch starts once, hookless.
- Core start removes leftover files under `commit-rules/`.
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
  commit pauses for itself only; with nine rules, or two long ones, the
  retry of the same command is a note that shows the rest, never a second
  pause; no match passes.
- Files: a staged change whose working copy was restored to `HEAD` pauses;
  an unstaged change under a rule with only README staged does not;
  `-a`, commit pathspecs, `git add -A`, `git add <path>` and a file written
  and added in the same command count; a move counts both sides.
- Commands: a heredoc body or quoted text mentioning `git commit` is not a
  commit, and the real commit after it still gets the first pause.
- `gh pr create --base release` on a branch cut from `release` compares with
  `release`; without `--base` the default branch.
- Two overlapping file-backed checks: for one rule, one pause and one note;
  for two different rules, both ids end up paused.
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
