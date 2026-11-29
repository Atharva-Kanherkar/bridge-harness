# feat/notes-sync-substrate: Test Contract

The parts of multiplayer and cloud Notes that need no server: a page's change log that a second install can take. Backend only, no wire method, no UI, no network call. Locked before implementation.

## Functional Behavior

### Local links stay local
- A page's project (`workspaceId`) and chat links (`sessionIds`) are not written to the shared page document. They are logged in `page_updates` as rows with `scope = 'local'`, replayed into a second Yjs document that never leaves the device.
- Page history lists shared changes only. A write that changes the page and a link is still one version; a link-only change is no longer a version (it was a property-only one, which the history dialog never listed).
- `notes/*` reads are otherwise unchanged: a note still reports its `workspaceId` and `sessionIds`, the Markdown file still carries `project:`, a file edit of `project:` is still imported, `rebuild_index` still restores both from the log, and a version read at an older `seq` still sees the links as they were then.
- Opening a store written by an older build (schema v5) moves every page's project and chat links into local rows and removes both keys from the shared document, in the migration's transaction. `updated_at`, `last_actor` and the page's file do not change, and a page whose file was up to date stays up to date.

### A change has an identity
- Every `page_updates` row has `update_id`, the first 16 bytes of the SHA-256 of its bytes in hex, and `n`, this device's order across all pages. The migration fills both for existing rows, in their existing order.
- Every row has `space_id`, the space its page belongs to. A page's space comes from its log rows, not from the `spaceId` property, so a page written on another install (whose personal space has another id) indexes into the space it was delivered to.

### Authorship
- Every row written while someone is signed in to Bridge carries `person_id`, the account's user id, whoever the `actor` is (a person, an agent, a model pass, a file import). Signed out it is null. The `actor` strings do not change.
- The runtime tells Notes who is signed in at startup, on sign-in and on sign-out.

### Export and remote apply
- `export_updates(space, after, limit, authored_here)` returns shared rows of that space with `n > after`, ascending, at most `limit` (capped at 500), with `next_after` and `has_more`. Local rows and the space's system database are never returned. `authored_here` keeps only rows this device wrote.
- `apply_remote(space, updates)` takes each change through the one write path: append to the log with the sender's `hlc`, `actor`, `device_id` and `person_id`, refresh the index, links and values, mirror the file, announce `notes/page_changed`. It returns how many were applied and how many were already known.
- It is idempotent and order-free: a change whose `update_id` is already logged for the page is skipped; delivering a batch twice, or two batches in either order, ends in the same pages.
- It refuses, writing nothing for that page: an `update_id` that does not match the bytes, bytes that are not a Yjs update, a space that does not exist, a page that already belongs to another space, and a change that would make a page a system database.
- The clock moves past every remote stamp it sees (bounded: a stamp more than a minute ahead of the wall clock is not followed), so a later local change sorts after it.
- `sync_cursor(space, peer)` and `set_sync_cursor` keep a `pushed` and a `pulled` position per space and peer.

### Spaces and owners
- `spaces` rows gain `owner_id` and `owner_kind` (`person`, `team`, `org`), both null until bound. `bind_space_owner` sets them; one owner binds at most one space.
- `create_space(name, owner_id, owner_kind)` makes a `team` space. `spaces()` lists every space.
- `drop_space(id)` removes a space whole: its pages, log rows, snapshots, indexes, assets, jobs, notices, cursors and Markdown files. The personal space is refused. Other spaces are untouched.

## Unit Tests

### Before (run on `main`, commit `test(notes): record what two installs do today`)
`notes/sync.rs`, each passing on `main` and stating a gap:
- `before_project_and_chat_ids_ride_in_the_shared_document`
- `before_a_second_install_cannot_take_the_first_ones_changes`: the log rows copied by hand index into a space the second install does not have.
- `before_a_change_has_no_identity_across_installs`
- `before_nobody_is_recorded_as_the_author`
- `before_a_space_has_no_owner_and_cannot_be_dropped`

### After (the same scenarios, rewritten in place)
`notes/sync.rs`:
- `project_and_chat_ids_stay_out_of_the_shared_document`: after create, link and unlink, no shared row's document holds either key; the note reads them back; a rebuild restores them.
- `a_second_install_takes_the_first_ones_changes`: export from A, apply on B: same title, body, tags, parent and state, listed on B, mirrored to a file, announced once per page; B's project and chat links for the page stay B's.
- `a_change_delivered_twice_is_stored_once`: applied 1 then 0, log length unchanged, `seq` unchanged.
- `changes_apply_in_any_order_and_converge`: both installs edit the same page offline (body on both, title on one, tags on the other) and swap: identical body, title and tags. A third install is handed every change newest first, one at a time, and ends the same, file included.
- `a_delete_and_an_edit_converge`, `a_database_row_converges`: tombstone wins on both; a row's cells and its database's schema match and the values index answers the same query.
- `export_pages_through_the_cursor`: `limit`, `next_after`, `has_more`, `authored_here`; local rows and the system database never appear.
- `remote_changes_are_refused_when_they_do_not_fit`: bad id, bad bytes, unknown space, wrong space, system database; nothing written.
- `changes_record_who_was_signed_in`: null signed out, the user id signed in, for a person write and an agent write; exported with the change and kept on the receiving install.
- `the_clock_follows_remote_stamps`: a local write after a remote one has a larger stamp; a stamp an hour ahead is not followed.
- `a_space_binds_to_one_owner`, `dropping_a_space_removes_it_whole`, `the_personal_space_cannot_be_dropped`.
- `sync_cursors_are_kept_per_space_and_peer`.

Added in review:
- `a_remote_rename_reaches_the_rows_files`: a property renamed on one install rewrites the rows' files on the other, and an outside body edit afterwards keeps the cell.
- `a_relation_between_pages_that_arrived_can_be_set`: cells are checked in the page's own space, through `set_values` and through an update that also changes a property.
- `a_page_that_arrives_backwards_keeps_its_creator`: an edit delivered before the page's first change ends with the same creator, creation time and last editor on both installs.
- `v5_migrates_to_v6_and_moves_local_links` also covers a page whose file was behind: it stays behind by the same changes.

`notes/store.rs`:
- `v5_migrates_to_v6_and_moves_local_links`: a v5 store with a page that has a project, two chat links and a mirrored file: after opening, the note reads the same project and links, its shared document has neither key, `updated_at` and `last_actor` are unchanged, `projected_seq` equals `seq`, every row has `update_id`, `space_id` and an increasing `n`, and a second open changes nothing.

`notes/doc.rs`:
- `local_properties_replay_from_their_own_rows`, `a_snapshot_keeps_local_properties`, `a_change_that_arrives_before_the_one_it_builds_on_waits_for_it`.

`bridge_account/tests.rs`:
- `notes_records_the_signed_in_account_and_forgets_it_on_sign_out`.

`notes/ids.rs`:
- `hlc_observes_a_remote_stamp`.

## Integration / Functional Tests
- The existing `bridge-core` notes suite, `bridged/tests/notes.rs` and `bridged/tests/notes_tools.rs` pass unchanged: nothing a `notes/*` method returns is different.
- `bridge-protocol` artifact drift test passes with no regenerated file (no wire change).

## Smoke Tests
- `cargo test -p bridge-core notes::`, `cargo test -p bridged --test notes --test notes_tools`, `cargo clippy` ratchet, `bun run lint`, `bun run build`.
- The full `bun run test` runs in CI.

## E2E Tests
- None: no surface changes. The migration is exercised on a copy of a real `notes.db` by the ignored test `a_copy_of_a_real_store_migrates_without_changing_what_it_shows`, which compares every page's project, chat links, author, time, body hash and file hash before and after.

## Manual / cURL Tests
- `sqlite3 notes.db "SELECT scope, COUNT(*) FROM page_updates GROUP BY scope"` after the migration shows `local` rows for pages that had a project or a chat link.
