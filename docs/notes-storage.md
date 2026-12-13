# Notes storage and navigation

Notes live as Markdown files under the configured notes root. `notes.db` stores
Yjs update history and rebuildable indexes; every person save, agent write, and
file import uses the same Notes service write path.

Schema v3 adds `pages_fts` (FTS5 with the `porter unicode61` tokenizer) and
`page_links`. Migration from v1 or v2 backfills live pages immediately.
`rebuild_index` replays the update log and reconstructs all three page indexes.

Search quotes each alphanumeric token and applies prefix matching with AND.
Results rank title matches above body matches, with tags also indexed. FTS5's
two unindexed identity columns receive zero BM25 weight, followed by title,
body, and tag weights of 5, 1, and 2. Stemming follows SQLite's Porter rules;
it does not equate every word with a similar meaning. A punctuation-only query
uses an escaped literal substring search.

Links use `[[Page title]]`, `[[Page title|Alias]]`, or
`<page url="bridge://p/<id>">Title</page>`. Inline and fenced code are excluded.
Wiki titles resolve case-insensitively within the same space, including the
first-line display title of untitled notes. Duplicate titles choose the oldest
live page, with its ID breaking ties. Unresolved links resolve when their target
arrives; deleted sources disappear from backlinks. Each backlink includes its
source page, kind, quoting line (at most 200 characters), and update timestamp.

## What another install needs

Schema v6 makes the change log something a second install, or a second person,
can take. Nothing here talks to a network: `notes/sync.rs` hands changes out
and takes them in, and whatever carries them is someone else's job.

A page is two Yjs documents. The shared one holds the words, the properties and
a database's records. The local one holds what only this install can resolve:
the project (`workspaceId`) and the chats (`sessionIds`) a page is linked to.
Both are logged in `page_updates`, told apart by `scope` (`shared` or `local`),
and replayed together, so a note reads the same as before and `rebuild_index`
still restores everything from the log. Only shared rows ever leave the device.
Opening an older store moves each page's project and chat links into local rows
and removes them from the shared document; the bytes of older rows are not
rewritten, so they still name those ids.

Every row also carries:

| Column | Meaning |
| --- | --- |
| `n` | This device's order across all pages. The cursor an export resumes from. |
| `update_id` | The first 16 bytes of the SHA-256 of the update, in hex. The same on every install, so a change delivered twice is stored once. |
| `space_id` | The space the page belongs to, the same on every row of a page. The index takes a page's space from here, not from its `spaceId` property, because a personal space has a different id on every install. |
| `person_id` | The Bridge account signed in where the change was made, or null. `actor` still says what kind of writer it was. |

`export_updates(space, after, limit, authored_here)` returns shared rows after
`n`, oldest first. `apply_remote(space, updates)` takes rows written elsewhere
through the write path's own steps (log, index, links, values, Markdown file,
`notes/page_changed`), keeping the sender's stamp, actor, device and account.
It is idempotent and order-free. A page whose changes do not fit is refused
whole and reported: an id that does not match the bytes, bytes that are not an
update, a page that belongs to another space, a page that would be a system
database. The clock follows remote stamps, up to a minute ahead of the wall
clock. `space_sync` keeps a `pushed` and a `pulled` position per space and peer.

A space can name the cloud owner it belongs to (`owner_id`, `owner_kind`: a
person, a team or an organization), one space per owner. `create_space` makes a
team space, and `drop_space` removes one whole, files included, for a
membership that ended. The personal space is never dropped.

Not shared yet: each space's system database (the Notes list's saved tabs stay
per install), images (`assets` rows), and reading a team space through the
`notes/*` methods. Two installs that move pages under each other at the same
moment can leave a cycle; the 64-ancestor bound stops traversal, and nothing
repairs it yet.

## Schema v7: shared pages

Specified by the artifacts contract ([`artifacts.md`](artifacts.md)) and
shipped by the sync slice (A1). Additive except for the
`spaces` rebuild.

- **`spaces.kind`** widens to `('personal', 'team', 'org', 'shared')`. SQLite
  cannot alter a `CHECK`, so the table is rebuilt in the migration's
  transaction with its rows and the `owner_id` unique index kept. `org` is an
  organization's own space; `shared` holds single pages someone shared with
  this person that belong to no space they are a member of.
- **`page_sync`** `(page_id TEXT PRIMARY KEY, owner_id TEXT NOT NULL,
  artifact_id TEXT, pushed_n INTEGER NOT NULL DEFAULT 0, pulled_seq INTEGER NOT
  NULL DEFAULT 0, snapshot_sha256 TEXT, scrubbed_v6 INTEGER NOT NULL DEFAULT 0,
  pinned_offline INTEGER NOT NULL DEFAULT 0, access_revoked_at TEXT,
  last_synced_at TEXT, last_error TEXT)`: one page's position against its
  cloud room. `scrubbed_v6 = 1` once a page whose older rows still name
  `workspaceId` or `sessionIds` (see above) has been rebuilt as a clean
  snapshot; nothing of such a page is uploaded before that.
- **`owner_sync`** `(owner_id TEXT PRIMARY KEY, feed_seq INTEGER NOT NULL
  DEFAULT 0, last_polled_at TEXT, last_error TEXT)`: the last position read
  from that owner's change feed (`OwnerCatalog`). A page's room is only woken
  when its head in the feed moved past `pulled_seq`.
- **`assets.sha256`** `TEXT`: the full 64-hex SHA-256 next to the 16-hex
  `hash` that names the local file, unique per `(space_id, sha256)`. Cloud
  addresses images by this value only.
- **`owner_asset_uploads`** `(owner_id TEXT NOT NULL, sha256 TEXT NOT NULL,
  uploaded_at TEXT NOT NULL, PRIMARY KEY (owner_id, sha256))`: which images
  this install already committed to an owner, so a second page using the same
  image uploads nothing.

What crosses to Cloud is still only shared rows, with two more rules: an
`actor` loses its local session id (`agent:claude:s1` becomes `agent:claude`),
and a page is never uploaded with `scrubbed_v6 = 0` if its log predates v6.

## Schema v8: who governs a shared copy

Shipped with editing shared pages (A5). One additive column:
**`page_sync.org_id`** `TEXT`, the organization that governs a copy in the
`shared` space, recorded when the copy is made. When access ends, a copy with
an `org_id` is wiped and one without is locked, and a later `404` carries no
artifact to ask, so the answer has to be on disk already. No copies existed
before v8, so older rows (pages in owner spaces) keep `NULL`.

## Reads

`notes/query_database` answers from SQL for the filter, sort, group and page,
then reads each returned row's cells from its Yjs document. A cell is the only
reason a query opens a document, and replaying one costs far more than the rest
of the query: a 50 KB page with a rewritten body can take a second, and a tab of
500 rows replays 500 of them. A caller that shows rows as pages passes
`notesOnly: true`, gets every row with an empty cells map, and opens no document
at all. The Notes list's tabs do this; table, board and calendar views ask for
cells and pay the replay.


Renaming a titled page rewrites incoming wiki links and matching child page tag
labels, preserving aliases and bytes outside the links. Each affected page gets
an attributed history update and a Markdown mirror through the normal write
path. Propagation commits each page separately.

`notes/update_note` accepts `parentId` or `clearParent: true`. Moving or promoting
an Inbox note opens it unless an explicit state was supplied. Parents must be
live pages in the same space and cannot be tasks, the page itself, or its
descendants. Validation shares the write transaction, rejects malformed cycles,
and examines at most 64 ancestors.

The editor link picker, backlinks panel, and nested sidebar tree consume these
backend capabilities in the frontend phase.

## Task extraction

Turn into tasks receives the note's text and its existing tasks, including each
task's ID, title, and source excerpt. The extractor prioritizes new outcomes and
omits tracked work. If it returns tracked work anyway, `existingTaskId` names the
supplied task ID; `null` or a blank string identifies a new outcome. A rewritten title or shorter
quote can therefore reuse a task, while separate outcomes sharing one sentence
can become separate tasks. Source excerpts ground suggestions in the note;
quotes alone do not determine whether two outcomes are the same work.

Acceptance preserves existing task IDs, edited titles and bodies, states, and
chat links. Repeated excerpt/title pairs are skipped. On reruns, missing,
malformed, or unknown identity decisions reject the reply before any tasks are
created. Accepting replies is serialized; if the set of task IDs changed during
generation, the reply must be regenerated against the current tasks. Each reply
allows at most 20 proposed new tasks; matched existing tasks do not use that
budget. While a reply streams, entries naming an existing task are not drawn
as drafts, so a restated task never flashes as a second row.

`live_task_reruns` in `notes/evals.rs` scores reruns against real models: tracked
work the person renamed must not come back as new, and appended work must be found.

## Linked task lifecycle

Starting a task links the created chat and moves an open or Inbox task to Doing
in the same write transaction. An explicit state takes precedence, and linking
cannot reopen a task marked Done or Archived while the chat was starting.
Repeated Start clicks while creation is pending start only one chat per task.

A linked task row offers Open chat instead of Start and follows its newest
linked chat's live status, including Running, Needs you, Ready to review,
Finished, Failed, and Stopped. If the chat details have not loaded, the row says
Chat linked. Chat completion does not mark a task Done; finishing or reopening
the task requires an explicit state change. Reopening a linked task returns it
to Doing; reopening an unlinked one returns it to Open. Done and Archived remain
authoritative over the chat status.

An unfinished task's own page offers New chat when it already has a chat link.
Done and Archived tasks offer no start action. Archived tasks do not count as
open, and the list says All done only when every task is Done.
