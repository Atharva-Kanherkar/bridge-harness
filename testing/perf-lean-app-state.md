# perf/lean-app-state: test contract

Locked before implementation.

## Plan note

Bridge note `01a2640c-8f24-7843-8385-0cef95c9441e` ("Plan: lean app state").

Live numbers from one Mac (Dec 11 2026): the webview held 3.0 GB (peak 6.0 GB).
`state/get_app_state` ran about 13 times a minute while chats were active, at
21.7 MB per read and 0.7 to 2 s per read (max 28 s). 27,558 of the 29,660
sessions were `imported`, 21,654 of them Bridge's own runs from
`<data>/chats/`, imported a day before imports learned to skip runs.

## Part 1: purge imported runs once

- `purge_imported_runs_once` removes imported sessions in Bridge folders and
  slash-command probes, the same set `purge_background` removes.
- It files nothing under projects: no workspaces are created and no
  `workspace_id` changes.
- It runs once per database (marker in `import_maintenance`). A later run that
  finds the marker does nothing.
- It does nothing while an import runs, and does not mark itself done then.
- A finished import's tidy counts as the one-time purge.
- Startup schedules it after a delay, holding only a weak reference: nothing
  happens before the delay, the core is never kept alive by the wait, and
  `startup_maintenance_leaves_existing_imported_chats_untouched` still holds.

## Part 2: delta app state reads

- New method `state/get_app_state_delta { since? }`, protocol 1.99, additive
  over 1.98.
- The first read, or a read naming an unknown, forgotten (older than 8) or
  pre-restart revision, answers `full`.
- A known revision answers with the changed and new sessions, the removed ids,
  and `projects`/`workspaces`/`events` only when they changed.
- No change keeps the same revision and an empty change.
- Applying any answer to the document at `since` reproduces the newest
  document exactly, order included. A reorder a client cannot reproduce
  answers `full`.
- The core DTO mirrors the wire type (`protocol_mirror`).
- Client: `api.state()` reads deltas. Unchanged sessions keep their object
  identity, and nothing changed returns the held document itself. A change is
  applied to the revision it names. A missing base rereads whole. A host
  without the method falls back to `state/get_app_state` for good. Other
  failures are passed on.

## Measured

- B7 bench on a copy of the real database: sessions and bytes per read before
  and after the purge, and the longest database hold.
- Bytes per read after the purge, full vs. a typical one-session change.
