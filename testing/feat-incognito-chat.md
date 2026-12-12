# Incognito chat: test contract

Locked before implementation. An incognito chat is a temporary chat. While it
is open it works like any other chat. When it ends, Bridge keeps nothing of it,
and where the harness offers a way to keep nothing on its side too, Bridge uses
it.

## When an incognito chat ends

- The person ends it (the chat's End action, which is archive for an incognito
  chat).
- Bridge quits: the daemon's graceful shutdown and the embedded host's exit.
- Bridge crashed or was killed: the next start erases every incognito chat it
  finds before anything else reads the store.

## Bridge keeps nothing

1. Ending an incognito chat removes every row that refers to it or to a session
   under it (workers, harness subagents): `sessions`, `session_entries`,
   `session_heads`, usage, queued input, title and memory jobs, the `events`
   audit rows whose `entity_id` is the chat, and every other table with a column
   that names the session. Ordinary chats keep every row.
2. Its search rows are never written: `session_entry_fts` and `chat_digests`
   stay without an incognito chat's text while it is open, so no other chat can
   find it and nothing remains in the full-text index afterwards.
3. Deleted pages are overwritten (`secure_delete`) and the WAL is checkpointed
   and truncated, so the text is not left in free pages or the WAL.
4. Its private scratch folder (`chats/<id>`) is removed.
5. A history snapshot taken while an incognito chat is open does not contain it.
6. No memory extraction run, no title job and no provider telemetry span is
   queued for it. Team telemetry sends no session, entry or prompt event for it.
7. Ending it twice, or ending an id that is gone, is not an error that leaves
   anything behind.
8. No other chat can find or read it with `chats_search` or `chats_read`, and
   it cannot be forked, mentioned, carried into an aside or handed off. It can
   still page its own history with `chats_history`.

## The harness keeps nothing, where it can

| Harness | Mechanism | Check |
| --- | --- | --- |
| Claude | Agent SDK `persistSession: false` | sidecar config carries it only for incognito; options builder maps it |
| Codex | `thread/start` with `ephemeral: true` | thread params carry it only for incognito |
| Pi | `--no-session` | launch args carry it only for incognito |
| OpenCode | session deleted on stop (`DELETE /session/{id}`, 2.x `/api/session/{id}`) | runtime issues the delete only for incognito |
| Others | none | Bridge-side erase only; the UI says so |

An incognito chat never resumes a provider thread natively (there is none to
resume); a restart restores it from Bridge's own copy of the conversation.

## Creating one

- `sessions/create_configured_chat(_session)` takes `incognito: true`.
- Refused with a reason for a project chat, an agent target, Auto mode or a
  worktree.
- A prewarmed process is never adopted by an incognito chat.
- The wire `Session` carries `incognito: true`; ordinary chats omit it.

## UI

- An icon-only button beside New Chat in the sidebar opens an incognito draft
  (a direct chat outside any project). Choosing a project, Auto mode or an
  agent, or a plain New Chat, turns it off.
- An incognito chat shows that it is incognito, what that means, and an End
  action that erases it. The sidebar marks it and offers End and erase instead
  of Archive, with no Fork or Mention.

## Tests

- Rust: `incognito::tests` (erase, sweep, snapshot scrub, FTS guard, side
  channels), adapter param tests for Codex, Pi, OpenCode and Claude config.
- Sidecar: `options.mjs` maps `incognito` to `persistSession: false`.
- Rust: `history_tools` keeps an incognito chat out of other chats' search and
  read.
- Vitest: the sidebar button's draft sends `incognito: true` with no
  reservation; Auto or New Chat turns it off; the chat shows its notice and
  badge; End warns and erases.
