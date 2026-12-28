# Import review

Bridge already has a versioned intermediate representation. The import job selects a reader, which produces a transfer bundle. Resolution reconciles identities and parent links inside the supplied bundles. Lowering turns chats, entries and setup into import candidates. Normalization and the commit layer apply validation, redaction, the import ledger and disabled setup. The job commits related candidates together so a refused family does not roll back unrelated chats.

The production job usually resolves one bundle at a time. Across batches and tools, the database uses native session keys to recognize the same chat. A changed transcript is reported separately and the original history stays in place. Workspace adoption has a separate path because Bridge reuses real directories.

| Source | What to verify | Fixture coverage |
| --- | --- | --- |
| Claude Code | JSONL and subagents, account roots, background probes, safe setup | claude_import, import_job, import_placement |
| Codex | Rollouts, parent threads versus forks, archive state, redacted setup | codex_import, import_job, import_continue |
| OpenCode | SQLite sessions, child links across batches and native continuation | opencode_import, import_job, import_continue |
| Conductor | Existing workspace folders, archived and detached worktrees, scripts and one-time warnings. Chats come through their agents. | conductor_import, import_worktrees, import_job |
| T3 Code | Native transcript or saved copy, titles, worktrees and interrupted replay | t3code_import, import_job |
| Orca | Sidebar groups, terminal sessions and worker links, including incomplete profiles | orca_import, import_job |
| Superset | Shared homes, custom configuration counts, terminal sessions, disabled setup and secret removal | superset_import, import_sources, import_job |

## Findings

- A T3 Code replay reached six processed files for a three-file plan. T3 Code, Orca and Superset start their plans over after interruption. They now start a fresh count and keep one-time warnings. Previously committed chats appear as already present. Claude Code, Codex and OpenCode retain their saved cursors.
- Superset discovery omitted custom agent configurations from the setup count. It now uses the same selection as the job.
- The initial status request could replace a newer live job for the same source. The screen now gives that live job priority.

## Remaining boundaries

- T3 Code, Orca and Superset choose the native transcript on discovery. If the file exists but cannot be parsed, the saved copy may never reach the resolver. A follow-up should test corrupt and empty native transcripts alongside good copies, and distinguish unreadable files from deliberate exclusions before retrying. Never bypass an exclusion or a schema refusal.
- The resolver can order parents before children within a bundle. Across batches the parent lookup requires a previously stored parent. Test a child arriving in an earlier batch than its parent, particularly across archived and active Codex folders, before promising order independence.
- Fixture coverage does not establish fidelity for every installed database version. Test new schema heads with sanitized snapshots before updating compatibility declarations.

## Visual checks

Screenshots use simulated sources and jobs. The four app icons come from the Conductor and T3 Code desktop bundles, [Orca](https://github.com/stablyai/orca/blob/main/resources/build/icon.png) and [Superset](https://github.com/superset-sh/superset/blob/main/apps/desktop/src/resources/build/icons/icon.png). They are bundled locally.
