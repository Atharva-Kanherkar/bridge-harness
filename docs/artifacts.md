# Artifacts: shared Bridge pages

An artifact is a Bridge note page that someone shared: with people, teams, their
organization, or anyone holding a public link. This document is the contract
every slice of epic #1455 builds against. Slice A0 (#1456) wrote it, together
with the wire types, the D1 migration, the Durable Object schemas and the test
contract in [`testing/feat-artifacts.md`](../testing/feat-artifacts.md).

Status: **sync, publish, versions, sharing, the web viewer, and reading and
editing shared pages in Notes shipped** (A1 #1457, A2 #1458, A3 #1459, A4
#1460, A5 #1461). Pages and their images sync through Bridge Cloud, and a page
can be published, named, restored, unpublished and shared from its page
header: with people by email, teams, the whole organization, or a public link,
within what the organization's policy allows. Invites and public links resolve
in the web viewer (A4). In Notes, the **Shared** section lists pages shared
with me and pages I published; a shared link opens the page itself when this
Mac has it and a read-only reader otherwise, with **Duplicate to my space**.
An editor opens an editable copy instead, kept in step with the owner's page
(below). The remaining slices still answer `artifact_not_available` (code 3100).

## The shape in one picture

```mermaid
flowchart LR
    Mac["Author Mac: notes.db, editor, agents"]
    Api["bridge-cloud Worker: auth, grants, quotas, audit"]
    Catalog["OwnerCatalog DO: one change feed per owner"]
    Room["PageRoom DO: one room per shared page"]
    D1["D1: directory, grants, epochs, audit"]
    R2["R2: snapshots, versions, images, preview cards"]
    Cache["Workers Cache"]
    Pages["bridge-pages Worker"]
    Browser["Viewer browser: static viewer app"]
    Sandbox["bridge-sandbox Worker: separate apex domain"]

    Mac -->|"batched edits, publish"| Api
    Mac -.->|"presigned upload"| R2
    Api --> Room
    Api --> D1
    Api --> R2
    Room -->|"coalesced head bump"| Catalog
    Room -->|"compacted Yjs state"| R2
    Browser -->|"/p/token"| Cache
    Cache -.->|"miss, at most every 30 s per location"| Pages
    Browser -->|"/a/id + ticket cookie"| Pages
    Pages --> D1
    Pages --> R2
    Browser -->|"untrusted HTML and app blocks"| Sandbox
```

## Six rules every slice keeps

1. **Cloud never runs heavy compute for a page.** Rendering happens in the
   viewer's browser. Agents and connectors run on people's own Macs and
   accounts. No model call and no MCP call runs on Bridge Cloud for an
   artifact.
2. **A public view never wakes a Durable Object.** Public reads stop at
   Workers Cache (`s-maxage=30`), backed by R2 on a miss. Private reads with a
   valid ticket run one Worker invocation with zero D1 reads.
3. **Rooms sleep when nobody is editing.** Hibernating WebSockets with
   automatic `ping`/`pong`, no keep-alive timers, and `OwnerCatalog` change
   feeds so idle rooms receive no polling.
4. **Private by default, fail closed.** Widening access is always an explicit
   act, audited, gated by organization policy, and confirmed by the person
   even when an agent runs in Full access.
5. **One write path.** People, local agents, cloud sandbox agents and browser
   editors all merge into the same `Y.Text("body")` / `Y.Map("props")` log in
   `yjs` v1 encoding, with identity verified by the server.
6. **Fresh install to working feature through the UI alone.** No SQL, no
   manual config edits, no dev commands.

## Decisions

D4, D6, D7 and D8 were proposed by A0 and **confirmed by the epic owner** before
A1 merged. Changing one now means a migration or a protocol minor.

### D1. One noun

An artifact is a shared page paired with a `cloud_pages` row and an `artifacts`
row in D1. There is no second note format and no second editor. Pages in a
`team` or `org` space use the same `PageRoom` transport as individually shared
pages; space membership computes an inherited role at access time.

### D2. Storage split

| Store | Holds | Never holds |
| --- | --- | --- |
| `OwnerStore` DO (`cloud/src/owner-store.ts`) | Untouched. Its pinned `SCHEMA` hash stays the same. | Anything artifact related |
| D1 `DB` | Directory and control-plane rows: `cloud_pages`, `artifacts`, `artifact_grants`, `artifact_email_invites`, `artifact_access_requests`, `owner_assets`, `artifact_assets`, `owner_quotas`, `owner_usage`, `r2_gc_queue`, `artifact_reports`, plus `organizations.policy_epoch` and `persons.authz_epoch` | Yjs updates, comments, version bodies, anything written per keystroke |
| `OwnerCatalog` DO (`idFromName(ownerId)`) | One monotonic `feed_seq` change log of page heads per owner | Page content |
| `PageRoom` DO (`idFromName(pageId)`) | The page's write authority: `meta`, `updates` tail, `snapshots`, `versions`, `comments`, `agent_dispatches`, `storage`, `revoked_tokens` | Anything for another page |
| `PurgeQueue` DO (`idFromName("global")`, in `bridge-pages`) | Revocation cache tags waiting to be purged | Content |
| R2 `PAGES_BUCKET` (`bridge-pages-<env>`) | Immutable objects, keys below | Mutable state |

R2 keys are scoped so an ownership transfer never breaks a URL and two tenants
never share an object:

| Object | Key |
| --- | --- |
| Compacted Yjs state | `pages/<page_id>/state/<sha256>.yjs` |
| Published version bundle | `artifacts/<artifact_id>/versions/<sha256>.json` |
| Optional preview card | `artifacts/<artifact_id>/og/<sha256>.png` |
| Image asset | `owners/<owner_id>/assets/<sha256>` |

D1 read replication runs with `mode = "auto"`. Reads that decide access
(cache-miss public pointer reads, private ticket minting, every `bridge-cloud`
mutation or access check) use `env.DB.withSession("first-primary")`, so a
lagging replica can never re-fill the edge cache with revoked content or answer
a stale grant. List reads (`shared_with_me`, the admin catalog) use
`withSession("first-unconstrained")`, or the caller's bookmark after a write.

### D3. A version is a deterministic JSON bundle

A published version is canonical JSON (RFC 8785 key order, UTF-8, `schema: 1`)
built in `bridge-core` (`notes/publish.rs`) so a headless agent in `bridged`
can publish with no window open. A13 mirrors the builder in TypeScript and a
parity test compares both on golden fixtures.

- A color theme is a `bridge-theme` fence with one line of JSON
  (`themes/share.rs`). It stays inline too: Bridge and the web viewer draw a
  sample of it, and a viewer from before it shows the code.
- Drawings (`excalidraw`), `diagram` and Mermaid fences stay inline in
  `markdown`. `features[]` lists the block kinds present so the viewer
  lazy-loads only the renderers it needs.
- `createdAt` is **not** part of the hashed bytes. It lives on the version row,
  so publishing unchanged content twice gives the same SHA-256.
- An embedded database view snapshots only its visible columns and its
  filtered rows, deterministically sorted, capped at 1,000 rows or 2 MB with
  `truncated: true`.
- No HTML is rendered on a server or on the Mac.

### D4. Links and domains (confirmed)

| Link | Form | Rule |
| --- | --- | --- |
| Canonical | `https://<pages-host>/a/<art_id>` | Always requires WorkOS sign-in. Never resolves anonymously. |
| Pinned or historical | `https://<pages-host>/a/<art_id>/v/<sha256>` | Role gated (see the matrix) |
| Public | `https://<pages-host>/p/<pub_token>` | `current_version` only |
| Embed | `https://<pages-host>/p/<pub_token>/embed` | Public only |
| In Bridge | `bridge://a/<art_id>` | Bridge also intercepts pasted `/a/` and `/p/` URLs |

Public content and embeds are never served under `/a/<art_id>`. Rotating the
public token therefore kills every earlier public URL and embed while
teammates' `/a/` bookmarks keep working.

Hosts: `bridge-pages-staging.agentclash.dev` and `bridge-pages.agentclash.dev`.
Untrusted HTML and app iframes (A4, A9) run on a separate Worker
(`bridge-sandbox-<env>`) bound to a **separate registrable apex domain**
outside `agentclash.dev`, so cookies, `SameSite`, storage partitioning and cache
namespaces are fully disjoint. The exact apex is chosen at staging setup.

### D5. Access is a union of grants plus one public switch

Access is the union of:

1. **Inherited space role.** Owner `team`: active member `editor`;
   `team_admin`, `org_admin`, `org_owner` get `owner`. Owner `org`: active
   member `viewer`; `org_admin`, `org_owner` get `owner`. Owner `person`: that
   person is `owner`. This differs on purpose from
   `cloud/src/directory.ts::ownerAccess().canWrite`, where plain team members
   are read only for `OwnerStore` collections.
2. **Direct grants** in `artifact_grants`: `principal_kind` in `person`,
   `team`, `organization`; `role` in `viewer`, `commenter`, `editor`. Team
   grants count **direct** membership only, the same as `ownerAccess()`: no
   cascade through nested `parent_owner_id`.
3. **Highest role wins**: `owner > editor > commenter > viewer`.
4. **Public link**, independent and nullable: `public_link_role` is `NULL` or
   `'viewer'`. D1 keeps `public_token_hash` (SHA-256, indexed, for lookup) and
   `public_token_ciphertext` (AES-256-GCM under `ARTIFACT_TOKEN_KEY`, bound to
   the artifact id, envelope `v1:<kid>:<iv>:<ct>`) so an owner on any device
   can copy the link again. The plaintext token is never stored or logged.
   Opening picks the key by `kid`; a link sealed under `_PREV` is sealed again
   under the current key on its next read. Retiring `_PREV` before every link
   has been read once breaks the unread ones, so two rotations in a row need a
   backfill read of every artifact with a link first.
5. **`visibility`** (`private`, `shared`, `organization`, `public`) is derived
   for display only and never stored.
6. **External email sharing** (only when `artifact_people_outside_org` is on)
   writes `artifact_email_invites`, one artifact and one role, redeemed only
   after a verified-email sign-in. Only the token's hash is stored: the link
   is in the answer of the share that made it and nowhere else, and copying it
   later means inviting the address again, which replaces the old link. Share
   by email finds a colleague only through WorkOS (exactly one user with that
   verified address who is a member of the governing organization), never
   through `persons.email`, which a client can set. It never creates a WorkOS organization
   invitation or membership (`cloud/src/orgs.ts`).

Organization policy defaults (A3 adds the keys): `artifacts = 'on'`,
`artifact_audiences = ['people', 'team', 'organization']` (public links off),
`artifact_people_outside_org = false`, `artifact_agent_publish = 'ask'`,
`artifact_agent_comments = 'owner_approve'`. A personal owner with no
organization may use every audience.

### D6. Web viewers read published snapshots (confirmed)

Web viewers always read frozen version bundles. Live editing runs for editors
in Bridge (A7) and later in the browser (A13). Viewers and public readers get
`current_version` only, unless the owner sets `allow_viewer_history = 1`
(default `0`).

### D7. Cloud can read content; boundaries are scrubbed (confirmed)

End-to-end encryption is out of scope. Cloudflare encrypts D1, Durable Object
storage and R2 at rest, and `public_token_ciphertext` is envelope encrypted.
Before anything crosses to Cloud, Bridge:

- rebuilds a clean snapshot for pages whose raw `page_updates` bytes predate
  `notes.db` v6 and still name `workspaceId` or `sessionIds` (see
  [`notes-storage.md`](notes-storage.md): v6 did not rewrite older bytes);
- strips the local session id from `actor` (`agent:claude:s1` becomes
  `agent:claude`);
- strips `harness`, `account` and `cwd` from a published personal app manifest
  (`bridge-core/src/apps/personal.rs::Manifest`).

### D8. Agents, concurrency and remote comments (confirmed)

- Republishing to the same effective access set does not ask, unless policy
  sets `artifact_agent_publish` to `always_ask` or `off`.
- Any widening (a new principal, a higher role, turning the public link on, an
  external email invite) asks **in every permission mode, Full access
  included**. The gate lives in `bridge-core` (`artifacts_agent.rs`).
- Stale-write checks (`if_rev`) live in `NotesService` (`notes/service.rs`).
  `notes/guards.rs` stays model-output grounding only.
- A teammate's "Send to agent" comment is untrusted input. It never runs
  unattended in a Full access chat. It follows `artifact_agent_comments`:
  `off`, `owner_approve` (default) or `page_only`.

How A6 (#1462) built it:

- **Revisions.** `notes_read` answers `rev` (`<seq>:<first 8 hex of the
  update id>`) and `isShared`. On a shared page (a team, org or shared space,
  or a page with an artifact) an agent's `notes_edit`, `notes_set`,
  `notes_draw` and `notes_html` (to change a block) need `ifRev`; without it they answer 409 `rev_required`. With an
  older one, a change to a block, field or drawing that also changed since
  answers 409 `stale` with what changed and who changed it, and nothing is
  written; disjoint changes merge. The check runs inside the write
  transaction (`notes/revision.rs`). A person's own edits are never gated.
- **Tools.** `notes_publish`, `notes_share` (Full access chats only),
  `artifacts_list` and `artifacts_open` (read-only chats too), served by
  `bridge-core/src/artifacts_agent.rs` on the chat-tools route.
  `artifacts_open` fences another person's page between
  `<untrusted_artifact>` markers with a source notice, pages it at 24 KiB so
  one answer stays under the tool cap, and never returns a `/p/` token or a
  public URL. `artifacts_list` says only whether a public link is on.
- **Widening waits for the person.** `notes_share` computes
  `widens_access(before, after)`. A widening change never reaches Cloud from
  the tool: it is stored (memory only, 30 minutes, at most 64) and the tool
  answers `needs_approval` with an `approvalId`. The chat shows a card
  (`AgentSharingCard`) that reads the stored change from Bridge, not the
  agent's words, and the person approves it once or declines it
  (`artifacts/get_agent_artifact_change`, `artifacts/decide_agent_artifact_change`,
  protocol 1.107). Approving re-reads the artifact and sends the stored change
  only if its `grant_epoch` has not moved. No tool argument skips the card.
  Narrowing runs at once. Resetting the link is not widening.
- **Policy.** Every agent call to Cloud carries `x-bridge-agent: <harness>`
  and, after the person approved it, `x-bridge-agent-approved: 1`. Cloud
  answers `403 policy_agent_publish_off` under `off`, and
  `policy_agent_publish_needs_approval` under `always_ask` without approval
  and for any agent widening without approval whatever the policy; the tool
  turns the latter into a card. These headers are Bridge's own word for who
  is acting: they keep an honest Bridge inside policy, they do not stop a
  person from calling Cloud with their own token from their own script. Page
  tokens (below) are the server-enforced boundary for cloud sandbox agents.
- **Attribution.** An agent's publish is stored with actor `agent:<harness>`;
  synced edits keep `agent:<harness>` plus the person they acted for. Page
  history says "Claude via you" or "Claude via a teammate", and a version an
  agent published says the same in the publish panel.
- **Page tokens (`page_tok`).** `POST /v1/pages/:page_id/tokens {harness,
  ttl_seconds?}` by an editor or owner with a registered device mints
  `pt1.<payload>.<HMAC-SHA256>` under `PAGE_TOKEN_KEY` for at most an hour
  (`503 tokens_unavailable` without the key, `403 policy_agent_publish_off`
  under `off`). It reads and writes that page's updates and images only
  (`updates:push`, `updates`, `state/:sha256`, `assets:presign`,
  `assets:commit`, `assets/:sha256`), without a device header; every other
  route and every other page answer 401. Each use rechecks the artifact's
  `grant_epoch`, takedown, the minter's `authz_epoch` and editor access, the
  organization's `policy_epoch` and `artifact_agent_publish`, and the room's
  `revoked_tokens`. Pushes are stored as the token's `agent:<harness>` for the
  minter. `DELETE /v1/pages/:page_id/tokens/:jti` by the minter or the page's
  owner stops it at once. `PageRoom.issued_tokens` (appended to the pinned
  schema) keeps each `jti`, its minter and expiry; the token is never stored.
  Minting and revoking audit `artifact.token_mint` and
  `artifact.token_revoke`.

### D9. Caching, purges and cost

`bridge-pages` turns Workers Cache on (`"cache": { "enabled": true,
"cross_version_cache": false }`) for its `PublicPages` entrypoint, so a deploy
never serves a page cached by the previous build (its HTML names the build's
script files). It lists its dynamic routes in `assets.run_worker_first`. The
viewer's built files are not served by `bridge-pages`: with Workers Cache on
they would be billed (R1), so `bridge-viewer-<env>`, an assets-only Worker with
caching off, serves them through a zone route `<pages-host>/assets/*`, which
takes precedence over the pages custom domain. Every file there is
content-hashed or under a versioned path and served `immutable`.

| Route | `Cache-Control` | Tags |
| --- | --- | --- |
| `/p/:token`, `/p/:token/bundle/:hash.json`, `/p/:token/assets/:sha256`, `/p/:token/og/:hash.png`, `/p/:token/embed` | `public, max-age=0, s-maxage=30, must-revalidate, no-transform` + `ETag` | `a:<art_id>`, `pt:<token_hash_16>`, `org:<org_id or personal>` |
| `/p/:token/pointer`, and a `302` from another version's bundle to the current one | `no-store`: the viewer checks the pointer when an image fails after a republish | none |
| `/a/:id*` | `private, no-store, no-transform`, images included, so a sign-out or revocation reaches them at once | none |
| `/m/a/:id`, `/m/u/:person/:sid`, `/m/o/:org` (markers, internal) | `public, max-age=0, s-maxage=30` | `a:<art_id>` with its `org:<org_id>`, `u:<person>`, `org:<org_id>` |

**Link previews.** Every shared link has a card. `/p/:token` shows the page's
title, summary and image. `/a/:id` and `/a/:id/og/:hash.png` show a signed-out
reader the same card, and never the token, only while the public link is on and
counts under the organization's policy; reading the page there still takes
signing in. Any other `/a/` address, one that names nothing included, gets one
generic card. The app draws the image (`src/notePicture.ts`, and
`src/themes/linkPicture.ts` for a theme) when a page is published or shared,
and after a start for the pages that have none. Until then the link shows
`og-default.png`.

`no-transform` keeps Cloudflare from rewriting pages, for example by injecting
its Web Analytics beacon into the HTML, which the page CSP refuses and a
private page must never carry.

- **Routine publishes purge nothing.** A new version reaches every location
  within 30 s through the cache lifetime. Meanwhile a cached shell can still
  name the version before, so a public bundle request for any other version
  answers a `302` to the current one, never cached (a kept redirect plus a
  restore would loop): only current bytes are served, and the page still opens. A private reader whose cached marker predates the
  publish gets one primary recheck before a refusal stands.
- **Revocations purge.** Unpublish, link reset, takedown, unshare and turning
  org public links off call `PAGES_PURGE.enqueueTags(...)` on `bridge-pages`.
  `PurgeQueue` batches up to 100 tags per `ctx.cache.purge({ tags })` and
  flushes at most once every 12 s. Workers Cache purges always run under the
  Free tier limit (5 requests a minute, bucket of 25, 100 operations per
  request) whatever the account plan, and a purge only reaches the entrypoint
  that issued it, so every purge goes through `PublicPages`.
- **Worst case is 30 s.** If a purge is dropped, the `s-maxage` ceiling still
  removes revoked content everywhere within 30 s.
- **Private tickets.** `/a/` authenticates with an `HttpOnly; Secure;
  SameSite=Lax` `bridge_web_session` cookie (WorkOS AuthKit with PKCE, seven
  days) plus a per-artifact HMAC-SHA256 ticket (`VIEWER_TICKET_KEY`, 10 minute
  TTL) set on `Path=/a/<art_id>` and `Path=/api/a/<art_id>`, so artifacts open
  in parallel tabs never overwrite each other's ticket. The ticket carries
  `grant_epoch`, `persons.authz_epoch` and `organizations.policy_epoch`. A
  request whose ticket matches three markers reads nothing from D1; any
  mismatch rechecks D1 on the primary and mints a fresh ticket or refuses.
- **Markers.** Each marker is a small JSON answer of `PublicPages` itself,
  fetched through its `SELF` service binding. The binding carries
  `props: { internal: true }`; the cache key includes `props`, so no outside
  request can read or fill a marker entry, and `/m/*` answers 404 without it.
  The marker URL uses the pages host: on staging (December 2026) entries
  fetched under another host were cached but not cleared by a tag purge. Tags
  match the revocations: `a:` for grants, link and version changes, `org:` for
  any narrowing of the organization's artifact policy, `u:<person>` when a
  member is removed, leaves, changes role, loses a team, or revokes a device.
  Directory sync (SCIM) changes bump `authz_epoch` without a purge, so they
  take effect within the markers' 30 s.
- **Telemetry split.** A cache hit does not run the Worker, so Workers
  Analytics Engine never sees it. Zone GraphQL Analytics or Logpush counts
  cached public views; Analytics Engine counts private and uncached requests.
- **Edit cadence.** Edits push at most every 2 s per page (A1). Live editing
  sends 100 to 150 ms debounced deltas (A7). A new link shares the latest
  version (`share_latest = 1`): the Mac that made the newest edit publishes the
  page 30 s after edits stop, at most once a minute per page, guarded by a
  monotonic `base_room_seq` compare-and-set (`cloud_sync/share_latest.rs`).
  Pinning a version or turning share latest off freezes the link. A Mac that
  only received the edit does not publish it; the 45 s peer fallback is not
  built yet.

#### Platform risks found in research (December 2026)

Checked against the Workers Cache documentation. Each one has an owning slice
that must prove or work around it before claiming the related acceptance
criterion.

| Id | Risk | What the docs say | Owner |
| --- | --- | --- | --- |
| R1 | Cache hits are not free | With Workers Cache on, every request is billed at the Workers request rate whether it is served from cache or not; only CPU time is skipped on a hit. The docs also say requests that are normally free, static asset requests included, become billed. Whether `run_worker_first` keeps viewer assets free is not stated. | Measured by A4 on staging (2026-12-12): cached `/p/` hits did not run the Worker, but hits and `/assets/*` requests both count in the account's Workers requests, so the viewer's files moved to `bridge-viewer-<env>` with caching off. A12 reports the per-1,000-view cost. |
| R2 | Query-string stripping may not reach the cache key | The cache key is path plus query string (not host). Zone cache settings do not apply to Workers Cache, and `cf.cacheKey` is ignored for browser requests. Nothing says a zone URL Rewrite Rule runs before the Workers Cache lookup. | Measured by A4 on staging: `?utm_source=a` and `?utm_source=b` each missed. The Worker answers a `/p/*` request with a query string with a `301` to the bare path. |
| R3 | Caching cannot be tested locally | Local Vitest does not exercise Workers Cache. | A4 and A12 prove caching on staging only (`cf-cache-status` headers, load script); local tests cover headers and tags. |

### D10. Assets and the interactive sandbox

- Cloud assets use the full 64-hex SHA-256. `notes.db` v7 adds it next to the
  local 16-hex `assets/<hash>.<ext>` name.
- Uploads go straight to R2 through an `aws4fetch` SigV4 presigned `PUT`
  signing the exact `Content-Type`, `Content-Length` and `If-None-Match: *`.
  `:commit` verifies `head()`, size and magic bytes before the asset counts.
- Every served image carries `X-Content-Type-Options: nosniff` and
  `Content-Security-Policy: default-src 'none'; sandbox`, so an SVG cannot run
  script.
- Interactive iframes run on `bridge-sandbox-<env>` with
  `sandbox="allow-scripts"` (never `allow-same-origin` or
  `allow-top-navigation`), a `MessageChannel` bound to `iframe.contentWindow`,
  and `connect-src 'none'`. Connector approval is pinned to the block's content
  hash and is asked again when it changes.
- A15 slice 4: a public page that runs an HTML or app block says "Made by a
  Bridge user. Not checked by Bridge." above the page. A page that is one HTML
  block fills the reading area in Notes, in the shared-page reader and on the
  web (`src/components/interactive/PageMode.tsx`). On the web that is the whole
  window under the bar, not the text column (`cloud/viewer/src/ReaderFrame.tsx`).
  The hostile checks
  (`scripts/e2e-interactive-blocks.mjs`) run through both relays, in Chromium,
  WebKit and a `WKWebView`.
- A15 slice 3: a note opens beside the chat that writes it, in the dock's Page
  pane (`src/components/notes/PagePane.tsx`, `src/chatPages.ts`), found from
  the chat in the change's actor. A block reports its first error or library
  that did not load (`host.error`); Bridge shows one line, and **Fix** sends it
  as quoted page data to the chat that wrote the note (`src/blockFix.ts`),
  never for content from outside the organization. `bridge.copy(text)`
  (`host.copy`) copies at most 100 KB while the reader is in the block.
- A15 slice 1b: an HTML block's relay is `/frame/v1/html` (in Bridge, the
  srcdoc relay with the same policy), whose `HTML_POLICY` also allows scripts
  from cdnjs.cloudflare.com, cdn.jsdelivr.net/npm/, cdn.tailwindcss.com,
  code.jquery.com, unpkg.com and cdn.plot.ly, and styles and fonts from
  Google Fonts, the hosts Claude artifacts allow. Fetch, sockets, remote
  images and frames stay blocked. App blocks keep `/frame/v1` and its closed
  policy. A loaded library is code the block runs, so it can do whatever the
  block's own script can, and no more.
- A15 block images: an HTML block may name an image of its page as
  `assets/<16 hex>.<ext>`. The host puts the image's `data:` URI in the name's
  place just before the block runs (`src/components/interactive/blockImages.ts`,
  at most 20 MB per block), in the `notes_html` picture and in exports too. The
  saved source keeps the name. An exported HTML block runs under `HTML_POLICY`,
  so opening the file may load a library from the hosts above; an exported app
  view keeps the closed policy.
- A9 part 1 as built: the viewer frames one relay page (`/frame/v1`) that
  takes the block's HTML once, from an allowed host, and runs it in an inner
  `sandbox="allow-scripts"` srcdoc. The widget's only way out is the port:
  `storage.*` calls, `host.resize`, and downloads the reader saves by hand.
  The relay's policy blocks fetch, sockets, images, styles, fonts, workers,
  forms and frames. WebRTC and DNS prefetch are not covered by CSP in every
  browser, so on the web a block may still leak a few bytes by those routes.
  Bridge runs blocks in a local srcdoc frame only once its webview has WebRTC
  off (the same switch as app previews); until then blocks stay static.
- Staging serves the sandbox from `bridge-sandbox-staging.<account>.workers.dev`
  (workers.dev is a public suffix, so it is a site of its own). Production
  waits for its own apex domain; until `SANDBOX_ORIGIN` is set there, HTML
  blocks render as a notice.
- A block's id is its `id=<id>` word when that is valid
  (`[A-Za-z0-9_-]{1,64}`, not starting `html-`, not used earlier on the page),
  else `html-<n>`, its place among the page's HTML fences. The bundle, the
  Rust publisher and the editor follow `testing/fixtures/html-block-ids.json`.
- Block storage lives in the page's `PageRoom`: shared keys any writer
  updates with `ifRev`, and personal keys per person. Publishing a page with
  an HTML block copies its shared values into the bundle as `sharedSnapshot`
  (2 MiB cap) for `/p/` readers; a page with no HTML block skips that read,
  and a failed read publishes without a snapshot. **Share latest** does not
  republish when only storage changed, so a public link shows the values of
  its last version.
- A9 part 2 as built: an app block is ```` ```app id=<id> ```` with the body
  `{"app":"<appId>"}` (and `"snapshot":true` when the author ticks **Include
  my data**). Ids follow the same rule as HTML blocks, counted per kind
  (`app-<n>`), and one name is never used by both kinds. The author's Bridge
  runs their latest locked version of the app. Publishing embeds the
  stripped app (`PublishedAppBlock`: no harness, account or cwd) with its
  `blockContentHash`, the SHA-256 of the canonical JSON of server, sorted
  reads and writes, view and sample arguments.
- The view's tool input is `{}` everywhere, so the author's kept reads match
  the calls readers' views make. A snapshot keeps only successful reads made
  while the block is open on the author's Mac, the newest per tool and
  arguments, at most 32 calls and 256 KB, oldest dropped. Turning the box off
  deletes it; writes are never kept.
- On the web, and in Bridge before the reader allows the app, calls answer
  from the snapshot or fail with `connectors_bridge_only`. In Bridge, a reader
  allows the block once per content hash with one of their own connected
  agents for its server (`approve_artifact_app_connection`). Reads then run
  through that connection, and each write asks first with a single-use
  token. The block always comes from the last bundle Bridge read and
  verified, never from the caller. A changed block is a new block and asks
  again.

### D11. The CRDT wire contract and the browser proxy

`notes/doc.rs` keeps Bridge Markdown in `Y.Text("body")` and metadata in
`Y.Map("props")`, in `yrs` 0.28 v1 updates (`decode_v1`,
`encode_state_as_update_v1`). A1, A7 and A13 all speak that schema; none of them
uses `y-prosemirror` or `Y.XmlFragment`. `update_id` is the first 16 bytes of
the update's SHA-256 in lowercase hex. Browser calls from `bridge-pages` for
comments (A8), storage (A9) and live WebSockets (A13) go through same-origin
`/api/a/:id/*` paths with `HttpOnly` cookies and a strict
`Origin === PAGES_ORIGIN` check, so `bridge-cloud` keeps its
`ADMIN_ORIGIN`-only CORS policy (`cloud/src/console.ts`).

### D12. Deletion, transfer, takedown and delayed cleanup

- Owner delete is soft (`deleted_at`), bumps `grant_epoch`, closes WebSockets
  and purges tags. An hourly cron hard-deletes after 30 days by draining the
  `PageRoom` (`deleteAlarm()`, `deleteAll()`) and queueing its R2 keys.
- No request handler deletes an R2 object. Candidate keys wait in
  `r2_gc_queue` (24 h, 1 h for superseded Yjs snapshots) and are checked again
  for live references before a batched delete.
- Admin takedown sets `takedown_at` and blocks the owner from republishing
  until an org admin clears it.
- Offboarding (`cloud/src/offboard-artifacts.ts`, run by the WorkOS webhook
  before any wipe, again on a repeated delivery) moves a managed person's
  pages shared with exactly one team to that team, and those shared with the
  organization or several teams to the organization's owner. It copies only
  the images the page uses (published ones and `assets/<hash>.` names in its
  text) to the new owner prefix, moves usage without a quota check, and
  writes `artifact.transfer`. Their pages shared with neither go to the bin.
  Everyone who leaves (WorkOS, console removal, or leave) loses their person
  grants and open invites (sent by them or waiting for their verified email)
  on the organization's pages. A guest's own pages stay theirs; only shares
  with the organization or its teams go. Every change is bounded by the
  event's time and settled from its audit rows, so a replay finishes a failed
  run and never removes anything made after a re-add.

## IDs and times

Every timestamp is UTC ISO-8601 with milliseconds (`toISOString()`), like
`cloud/migrations/0001_directory.sql`.

| Id | Pattern | Entropy |
| --- | --- | --- |
| Artifact | `^art_[A-Za-z0-9]{24}$` | about 142 bits; never equal to the page id |
| Public token | `^pub_[A-Za-z0-9_-]{43}$` | 32 random bytes |
| Email invite | `^ainv_[A-Za-z0-9]{24}$` | |
| Access request | `^areq_[A-Za-z0-9]{24}$` | |
| Abuse report | `^arep_[A-Za-z0-9]{24}$` | |
| Comment, thread | `^cmt_[A-Za-z0-9]{24}$`, `^thr_[A-Za-z0-9]{24}$` | |
| Agent dispatch | `^dsp_[A-Za-z0-9]{24}$` | |
| Sandbox token `jti` | `^ptok_[A-Za-z0-9]{24}$` | |
| Page | UUIDv7 (`notes/ids.rs`) | |
| Content hash | `^[0-9a-f]{64}$` | full SHA-256 |
| Yjs `update_id` | `^[0-9a-f]{32}$` | `notes/doc.rs::update_id` |

`cloud/src/artifact-ids.ts` and `bridge-protocol` both export these patterns.

## Roles

| Action | Public `/p/` | Viewer | Commenter | Editor | Owner | Org admin override |
| --- | --- | --- | --- | --- | --- | --- |
| Read `current_version` | Yes | Yes | Yes | Yes | Yes | Metadata; unpublish or delete without a content grant unless a member |
| Read a historical version | No | If `allow_viewer_history` | If `allow_viewer_history` | Yes | Yes | Audit metadata only |
| Duplicate to personal space | Yes, if opened in Bridge | Yes | Yes | Yes | Yes | If a reader |
| Read comments | No | Yes | Yes | Yes | Yes | If a reader |
| Add a comment or reply | No | No | Yes | Yes | Yes | If a reader |
| Resolve own comment | No | No | Yes | Yes | Yes | No |
| Resolve anyone's comment | No | No | No | Yes | Yes | No |
| "Send to agent" | No | No | No | Yes | Yes | No |
| App storage `personal` | Host `localStorage` only | Yes (512 KB) | Yes (512 KB) | Yes (512 KB) | Yes (512 KB) | n/a |
| App storage `shared` | Read-only snapshot | Read; write only if the artifact opts in | Read and write, confirm first write | Read and write, confirm first write | Read and write | n/a |
| Live Yjs pull, push, co-edit | No | No | No | Yes | Yes | No |
| Publish, pin, restore (same access) | No | No | No | Yes | Yes | No |
| Delete or redact a historical version | No | No | No | No | Yes | Yes |
| Mint or revoke a scoped `page_tok` | No | No | No | Yes, if policy allows | Yes | Revoke only |
| Grants, invites, public link, `share_latest`, delete | No | No | No | No | Yes | Unpublish, takedown, delete, disable link |

## The wire contract (protocol 1.97, sharing additions in 1.100, reading in 1.102, editing in 1.103)

All twenty-one methods live in the `artifacts` domain. Until their slice lands,
each one answers `artifact_not_available`. Since A2, `list_artifacts` answers
the `page` filter (the page's own artifact, or an empty list); since A5 it
answers `mine` and `shared_with_me` too, with one Cloud request and no page
room.

| Method | Params | Result | Lands in |
| --- | --- | --- | --- |
| `artifacts/publish_artifact` | `pageId`, `name?`, `baseRoomSeq?` | `PublishArtifactResult` | A2 |
| `artifacts/share_artifact` | `artifactId`, `grants?`, `removeGrants?`, `publicLink?`, `invites?`, `revokeInvites?`, `shareLatest?`, `allowViewerHistory?`, `allowViewerSharedStorage?` | `Artifact` | A3 |
| `artifacts/unpublish_artifact` | `artifactId` | `Artifact` | A2 |
| `artifacts/delete_artifact` | `artifactId` | `UnitResult` | A2 |
| `artifacts/get_artifact` | `artifactId` | `Artifact` | A2 |
| `artifacts/list_artifacts` | `filter`, `pageId?`, `cursor?`, `limit?` | `ArtifactList` | A5 |
| `artifacts/list_artifact_versions` | `artifactId`, `cursor?`, `limit?` | `ArtifactVersionList` | A2 |
| `artifacts/name_artifact_version` | `artifactId`, `hash`, `name` | `ArtifactVersion` | A2 |
| `artifacts/delete_artifact_version` | `artifactId`, `hash` | `UnitResult` | A2 |
| `artifacts/restore_artifact_version` | `artifactId`, `hash` | `Artifact` | A2 |
| `artifacts/reset_artifact_link` | `artifactId` | `Artifact` | A3 |
| `artifacts/revoke_artifact_invite` | `artifactId`, `inviteId` | `Artifact` | A3 |
| `artifacts/decide_artifact_access_request` | `artifactId`, `requestId`, `decision` (`approve`, `deny`), `role?` | `Artifact` | A3 (1.100) |
| `artifacts/open_artifact_link` | `url` | `OpenArtifactLinkResult` | A5 |
| `artifacts/duplicate_artifact` | `artifactId` | `DuplicateArtifactResult` | A5 |
| `artifacts/read_artifact` | `artifactId` | `ArtifactReading` | A5 (1.102) |
| `artifacts/read_artifact_image` | `artifactId`, `sha256` | `ArtifactImage` | A5 (1.102) |
| `artifacts/sync_shared_page` | `artifactId` | `SharedPage` | A5 (1.103) |
| `artifacts/pin_shared_page` | `pageId`, `pinned` | `SharedPage` | A5 (1.103) |
| `artifacts/remove_shared_page` | `pageId` | `RemoveSharedPageResult` | A5 (1.103) |
| `artifacts/copy_shared_page` | `pageId` | `CopySharedPageResult` | A5 (1.103) |

Event `artifacts/changed` carries `{ artifactId, pageId, reason }`.

Protocol 1.102 adds reading a shared page this Mac does not have.
`open_artifact_link` takes `bridge://a/<id>` or a link on this build's pages
host (`/a/<id>`, `/a/<id>/v/<hash>`, `/p/<token>`, each with an optional
`#slug`; nothing else) and answers the artifact with `localPageId` when a page
in my personal, team or organization space is that page. `read_artifact`
answers the current version: `title`, `markdown` with each database block as a
Markdown table (cut to the rows the bundle carried, and saying so), and the
images it shows (`sha256`, `shortHash`, `mime`). A public-link reading goes
through the pages host, so the token never reaches a `/v1/` URL.
`read_artifact_image` answers one of those images (base64 `data`, its SHA-256
checked), only for a page read this run. `duplicate_artifact` stores every
image first, then makes a page in my personal space whose first line is
`> Duplicated from <title>`, with no link back. A page that is gone or no
longer shared answers "This shared page does not exist, or you can no longer
open it.", and once per listed page an `artifacts/changed` with
`access_revoked`. `AccountStatus.pagesOrigin` names the pages host, so the app
knows which web links to open in Notes. It opens them there only while someone
is signed in; signed out they stay web links, so a public link still opens in
the browser. The **Shared** section follows each list's `next_cursor` for up to
four pages per refresh, since `mine` counts unpublished artifacts and a page
can come back short. The reader's "Access removed" state offers the page's
`/a/` address in the browser, where a colleague can ask the owner for access.

Protocol 1.103 adds editing a page shared with me. An `editor` or `owner`
opening a page that is in none of this install's own spaces gets a copy of it
in a local `shared` space (one per install, no owner, never listed, searched
or pushed as an owner target). `sync_shared_page` makes or reuses that copy,
records `page_sync(page_id, owner_id, artifact_id, org_id)`, pushes this
install's unsent rows under the owner, then pulls that one room: two room
requests at most. A page in one of my own spaces answers that page with
`mirrored: false` and syncs nothing; a `viewer` or `commenter` is refused,
since the reader is theirs. It answers `SharedPage { artifactId, pageId, role,
mirrored, orgOwned, pinned, state, lastSyncedAt }`, `state` being `live`,
`offline` (no answer from Cloud, with a copy on disk) or `revoked`. Notes calls
it on open and every 15 s while the copy is open and Bridge has focus.

A sync pass pushes every copy with unsent rows and pulls pinned copies not
pulled in the last 5 minutes; it never pulls an unpinned copy. **Pin offline**
(`pin_shared_page`) allows 25 pins. Once the page shows up in an owner space's
feed (the person joined that team), the copy's unsent rows are pushed and the
copy goes; the page arrives in the owner space with no second copy.

Access ends on a `404` or `403` for the artifact or its room, or on a role
below `editor`. It is noticed on open, in a pass for edited or pinned copies,
and when a whole `shared_with_me` list (no cursor in or out) leaves a copy's
artifact out: then up to 10 such copies are asked about, one artifact request
each. A copy of an organization's page (`org_id` set) is then wiped:
its rows in every page table, its images no other copy names, and its `.md`
file. A copy of a person's page is locked instead (`access_revoked_at`): it
stops syncing, refuses edits, and opens read only with **Save a personal
copy** (`copy_shared_page`, a new personal page with the copy's text, unsent
edits and images, first line `> Copied from <title>`) and **Remove from
Shared** (`remove_shared_page`). Both send `artifacts/changed` with
`access_revoked`. A `bridge://a/` link clicked inside a browser tab stays out
of the tab; the shell hands it to Notes (`bridge-open-artifact`).

Protocol 1.100 adds, all optional so a 1.99 reader still parses an `Artifact`:
`ArtifactEmailInvite.inviteUrl` (present only in the answer of the share that
made the invite), `ArtifactGrant.email` and `ArtifactAccessRequest.email` (the
address WorkOS verified), `ArtifactGrant.suspended` and
`Artifact.publicLinkSuspended` (what the policy pauses, below),
`ShareArtifactParams.revokeInvites`, `Artifact.accessRequests` (pending requests, owner only) and
`Artifact.sharingPolicy` (`{ artifacts, audiences, peopleOutsideOrg }` of the
governing organization, `null` for a person no organization manages).

The governing organization is the owner's managing organization today, not the
one recorded when the page was first published: a person who joins a managed
organization brings their existing pages under its policy. `policy_refused`
reasons are `policy_artifacts_off`, `policy_audience_<audience>` and
`policy_people_outside_org`; the Mac shows each in plain words. Narrowing
(removing access, turning a link off, revoking an invite) always works, even
under a takedown or with artifacts off.

Policy is enforced when access is read, not only when it is granted. A grant
of an audience the policy no longer allows (artifacts off, the audience
removed, or a person outside the organization once outsiders are off) gives
no access and shows as `suspended`; a public link the policy no longer allows
opens nothing and shows `publicLinkSuspended`. Nothing is deleted, so allowing
it again restores it. Accepting an invite and approving a request check the
policy at that moment too.

Errors use their own range, 3100 to 3199, and carry typed detail in the
JSON-RPC error's `data` (`ArtifactErrorDetail`, tagged by `kind`):

| Code | Name | `data` | Meaning |
| --- | --- | --- | --- |
| 3100 | `artifact_not_available` | `{ kind: "not_available" }` | This build or this Cloud cannot do it yet |
| 3101 | `artifact_stale` | `{ kind: "stale", currentRev }` | The write was based on an older revision |
| 3102 | `artifact_quota_exceeded` | `{ kind: "quota_exceeded", resource, limit, used }` | A per-owner quota refused it |
| 3103 | `artifact_policy_refused` | `{ kind: "policy_refused", reason }` | Organization policy refused it |
| 3104 | `artifact_takedown_active` | `{ kind: "takedown_active", reason }` | An admin took the artifact down |

## Audit actions

`cloud/src/audit.ts` lists 24 artifact actions, documented in
[`cloud/README.md`](../cloud/README.md): `artifact.create`, `artifact.publish`,
`artifact.version_restore`, `artifact.version_delete`, `artifact.share`,
`artifact.unshare`, `artifact.role_change`, `artifact.invite_create`,
`artifact.invite_accept`, `artifact.invite_revoke`, `artifact.link_create`,
`artifact.link_reset`, `artifact.link_disable`, `artifact.unpublish`,
`artifact.takedown`, `artifact.takedown_clear`, `artifact.transfer`,
`artifact.delete`, `artifact.expire`, `artifact.token_mint`,
`artifact.token_revoke`, `artifact.report`, `artifact.access_request`, `artifact.access_deny`.

## Local `notes.db` v7 and v8

Specified in [`notes-storage.md`](notes-storage.md#schema-v7-shared-pages);
the v7 migration shipped in A1, and v8 (`page_sync.org_id`) in A5.

## Cloud routes added by A1 and A2

| Route | Purpose |
| --- | --- |
| `POST /v1/pages/:page_id/updates:push` | Push Yjs updates (at most 50 and 3 MiB per request); answers each update's room `seq`. A page registered to another owner answers `404` |
| `GET /v1/pages/:page_id/updates?after=` | Pull updates, or the compacted snapshot's hash plus its tail |
| `GET /v1/pages/:page_id/state/:sha256` | The compacted snapshot bytes |
| `GET /v1/owners/:owner_id/pages/changes?after=` | The owner's page change feed (`reset` when the cursor fell off) |
| `POST /v1/pages/:page_id/assets:presign`, `assets:commit` | Presigned R2 PUT for an image, then a content check that deletes wrong bytes |
| `GET /v1/pages/:page_id/assets/:sha256` | Image bytes by full SHA-256 or its 16-hex prefix (the name a page's markdown carries). `x-bridge-sha256` names the full hash; a prefix clash answers `409 asset_ambiguous` |
| `POST`, `GET /v1/pages/:page_id/artifact` | Create the page's artifact, or find its live one (`404` when none) |
| `GET`, `PATCH`, `DELETE /v1/artifacts/:artifact_id`, `POST .../unpublish` | Read, rename, delete, unpublish |
| `GET /v1/artifacts/:artifact_id/versions`, `PUT`, `GET`, `PATCH`, `DELETE .../versions/:hash` | List, upload a canonical bundle, read, name, delete a version |
| `POST /v1/artifacts/:artifact_id/current` | Move the current pointer: `manual` by compare-and-swap, `auto` forward only by `base_room_seq`, `restore` |

## Cloud routes added by A3

| Route | Purpose |
| --- | --- |
| `PATCH /v1/artifacts/:artifact_id` | Also takes `public_link_role` (`viewer` or `null`), `share_latest`, `allow_viewer_history`, `allow_viewer_shared_storage`. Creating a link answers its URL once |
| `POST /v1/artifacts/:artifact_id/link:reset` | New link token by compare-and-swap on the old hash; the old URL stops resolving (`409 public_link_off` when there is no link) |
| `POST /v1/artifacts/:artifact_id/share` | Every change of one share (`remove_grants`, `revoke_invites`, `grants`, `invites`, `public_link_role`, the three settings) in one D1 batch: all applied or none. A guard row aborts the batch when the artifact, its `grant_epoch` or, for a widening, its takedown or `policy_epoch` moved since the plan (`409 artifact_changed`). At most 100 changes. This is the route the Mac uses |
| `PUT`, `DELETE /v1/artifacts/:artifact_id/grants/:kind/:principal` | Grant or remove a person, team or the organization (`kind` = `user`, `team`, `org`) |
| `POST /v1/artifacts/:artifact_id/invites`, `DELETE .../invites/:invite_id` | Invite by email (an organization member becomes a direct grant), revoke. Invites expire after 7 days and replace an open invite to the same address |
| `POST /v1/artifact-invites/accept` | Redeem an invite token; WorkOS is asked for the signed-in person's email, which must match and be verified, and the takedown and policy are checked again. Every refusal answers the same `404` |
| `POST`, `GET /v1/artifacts/:artifact_id/access-requests`, `POST .../access-requests/:request_id:decide` | A colleague asks for access (one pending request each); the owner lists the newest 50 from current members and approves with the role they pick (view by default) or denies. A requester who has left the organization is closed as denied |

Limits: at most 200 grants and 50 open invites per artifact (`409
share_limit`); 30 invites per inviter and 20 access requests per requester per
hour (`429 rate_limited`); a denied requester waits 7 days before asking again,
and decided requests are deleted after 30 days. Request notes lose control,
bidirectional and zero-width characters.

Migration `0003_artifact_sharing.sql` adds `persons.verified_email` (written
only from WorkOS answers) and the two indexes the rate limits read.

## Cloud routes added by A5

| Route | Purpose |
| --- | --- |
| `GET /v1/artifacts?filter=mine\|shared_with_me&cursor=&limit=` | Notes' **Shared** section. `mine` is every live artifact whose owner the caller administers (their own, a team they lead, anything in an organization they run) or that they made in a space they still belong to, published or not; `shared_with_me` is every live, published, not taken-down artifact in a team or organization of theirs, or that a counting grant reaches, minus `mine`. Newest `updated_at` first, ties by id. `limit` 1 to 200 (default 50), but a page builds at most 50 rows: each row is the view `GET /v1/artifacts/:id` gives, behind the same access check on the primary, about six D1 queries. The candidate scan reads `first-unconstrained`. A page can come back short with a `next_cursor` when candidates fail the check |
| `POST /v1/artifacts:resolve` | `{public_token}` in the body, never the URL: the artifact a pasted `/p/` link opens, as the caller sees it, at least `viewer`. A bad, reset, off, suspended, taken-down, deleted or unpublished link is one uniform `404` |

## Cloud routes added by A6

| Route | Purpose |
| --- | --- |
| `POST /v1/pages/:page_id/tokens` | `{harness, ttl_seconds?}`: a page token for a cloud sandbox agent, by an editor or owner with a registered device. Answers `201 {token, jti, expires_at}` once |
| `DELETE /v1/pages/:page_id/tokens/:jti` | Stop a page token now, by its minter or the page's owner |

## Cloud routes added by A7 and A8

| Route | Purpose |
| --- | --- |
| `GET /v1/pages/:page_id/ws` | A7 live socket for an `editor` or `owner` with a registered device (WorkOS token; a page token answers `401`). Without `Upgrade: websocket` it answers `426 upgrade_required`; no access is the same `404` as a missing page; 100 open sockets answer `503 room_full`. Binary frames, kinds 1 to 9 (see `testing/feat-artifacts.md`); lost access closes `4403`, at once on a share change and otherwise within the 60 s recheck |
| `GET`, `POST /v1/pages/:page_id/comments` | A8 threads at the caller's role (`role`, `can_comment`, `can_resolve_any`, `can_send_to_agent`, each thread with its comments, names, labels and latest request), or a new thread, reply, or the agent's reply under a claimed request (`dispatch_id`, `claim_token`) |
| `PATCH`, `DELETE /v1/pages/:page_id/comments/:id` | Edit or delete one's own comment |
| `PATCH /v1/pages/:page_id/comments/:id/anchor` | An editor's Bridge gives a quote anchor its Yjs sticky pair |
| `POST /v1/pages/:page_id/comments/:id/resolve` | `{resolved}`: one's own thread from `commenter`, any thread from `editor` |
| `POST /v1/pages/:page_id/comments/:id/dispatch` | Ask the page owner's agent to answer; `429 dispatch_rate_limited` past 10 an hour per requester or 60 per page |
| `GET /v1/pages/:page_id/dispatches`, `POST .../dispatches/:id:claim`, `:heartbeat`, `:finish` | The agent's person lists requests, claims one (120 s lease, three attempts, 24 h life), keeps it alive and finishes it |
| `bridge-pages`: `/api/a/:id/comments*` | The web viewer's same-origin comment routes for a signed-in reader at the role the ticket gate gives. The agent's fields are refused here, and `/p/` serves no comments |

### Live editing in Bridge (A7)

Opening a synced page an editor may change (their own synced space, or an
editable shared copy) opens one socket per page through
`notes/set_active_page`; leaving keeps it 120 s. Typing still saves locally
first and pushes through the socket, and the HTTP pass remains the fallback.
Other editors' carets and selections come as `notes/presence_changed` and are
drawn as decorations; nothing about presence is stored on either side.

### Comments (A8)

Comments live in the page's `PageRoom`, so a page has to be synced to take
them; Notes shows the rail beside a synced page and nothing on others.

- An anchor is a W3C quote (`exact`, 32 characters of `prefix` and `suffix`,
  offsets). Bridge adds a Yjs sticky pair when it can. Placing a thread tries
  the sticky pair while the text under it is still the quote, then the quote
  with its context nearest where it was, then the quote alone when unique,
  then the pair while half the passage is left; otherwise it is **Detached**.
  A quote taken on the web is rendered text, so it is also looked for in the
  Markdown as it reads (marks, link targets and line markers dropped).
- The web viewer shows comments on the latest version of a private link only.
  Selecting text and choosing **Comment** quotes the rendered passage;
  passages are marked with the CSS Custom Highlight API, so the page's own
  DOM is never changed.
- **Send to agent** asks the page owner's agent. Under `page_only`, or when
  the owner asks, one install claims the request and runs one hidden turn
  with no tools; the answer is a reply and, optionally, edits to that page
  only. The turn uses the owner's default chat model, or another signed-in
  agent that can run read-only when that one cannot (Grok, Pi, Cursor,
  registry agents). A failed request's card says why. Under `owner_approve` a teammate's request waits as **Waiting for
  you** until the owner chooses page only, the page's chat, or dismiss. The
  page's chat is the newest direct chat that edited the page; it answers with
  `notes_comment_reply` and keeps its own access.
- Comment words, names and the page are fenced as untrusted input in every
  prompt, and comment bodies are shown as text, never as Markdown or HTML.

## Add to Bridge

The web page of a theme opens the desktop app with `bridge://theme/a/<art_id>`,
or `bridge://theme/p/<token>` on a public link, and `/<n>` for the nth theme of
a page with several. The app registers `bridge://` with macOS and Linux, and
takes nothing but theme links from outside: any website can send one. The link
names no server, so a page is only ever read from the pages host of this build.

`config/take_linked_theme` (protocol 1.138) reads the page and answers the
checked theme, with its picture stored on this Mac. A public link is read
without the account, through `/p/<token>/pointer`, `bundle` and `assets`. A
private page needs the account it was shared with. The app then saves and wears
the theme and offers Undo. In a browser tab inside Bridge, where no browser
asks first, the link counts only when the tab shows a page of the pages host.

## Lists of themes

One public list, and one for each team and organization. They are not made of
artifacts: a page always shows its newest version, and a list shows only the
version that was checked. The text of a theme is at most 192 KB and is kept in
D1 by its SHA-256 (`theme_copies`).

| Route | Purpose |
| --- | --- |
| `GET /v1/themes?sort=new\|added&mode=light\|dark&q=&after=` | The public list, 24 a page, without an account. A marker from two daily counts ago answers `410 list_moved` |
| `GET /v1/themes/:id` | One public theme with its text |
| `POST /v1/themes` | `{list, theme, mine, named}`. Public: up at once. A team's or organization's: waits, unless the caller is its admin. `409 theme_listed_already`, `429 theme_day_limit` |
| `PUT /v1/themes/:id`, `POST .../withdraw` | A new version, or off the list for good, by its author |
| `GET /v1/me/themes` | What the caller submitted, with its state and the reason it was refused |
| `GET /v1/owners/:owner_id/themes`, `.../themes/:id`, `.../themes/waiting` | A team's or organization's list, for members; what waits, for its admins |
| `PUT /v1/owners/:owner_id/themes/pictures/:sha256` | The bytes of a picture, by any member, before the theme that uses it: JPEG, PNG or WebP, 10 MB, 20 new ones a person a day, 50 MB a person that no theme uses |
| `GET /v1/owners/:owner_id/themes/pictures/:name` | The picture a theme calls `assets/<name>.<ending>`: of a theme on the list, for members; any, for its admins |
| `POST /v1/themes/:id/approve`, `.../reject` | `{hash}`, `{hash, reason}`: a decision on one version. `409 theme_moved` when it changed since |
| `POST /v1/themes/:id/remove`, `.../restore` | An admin of a team's or organization's list |
| `POST /v1/themes/:id/added`, `.../report` | Count the caller once; report a public theme |
| `GET /v1/ops/theme-reports`, `POST /v1/ops/themes/:id` | The operator, for the public list: `node scripts/cloud-abuse-triage.mjs themes` |

Every version is checked by the app's own checker (`src/themes/check.ts`) and
needs a license from the list Bridge imports under, or its author's word. With
`named`, the list shows the author's name as it was when they sent the version,
and never an address. A scene that ships with Bridge may be behind a listed
theme. A person's own picture or CSS may only be on the list of a team or an
organization, where an admin sees both before anybody else does: the public
list answers `theme_picture` or `theme_css`. The same look is listed once. A
person submits five a day.

A picture is in R2 under `themes/<owner>/<sha256>/<random>` and in
`theme_pictures`, and counts toward the owner's space. A theme that names one
the list does not have is refused with `409 theme_picture_missing`. An hourly
run takes away the ones no theme has used for a day, through `r2_gc_queue`. A
key is in that queue before its bytes are stored and leaves it with the row, so
an upload that breaks off leaves nothing behind.

What a list shows is one column, `shown`, kept by triggers on every change of a
listing, of an organization's policy and of who manages a person. Each order
has its own partial index over it, so a page reads as many rows with 10,000
themes as with 100. "Most added" sorts by a count taken once a day.

Decisions are audited as `theme.approve`, `theme.reject`, `theme.remove` and
`theme.restore`. The operator's have no actor and no organization.

## Secrets, bindings and Cloudflare prerequisites

| Resource | Where | Purpose, and behavior when absent |
| --- | --- | --- |
| D1 read replication (`mode = "auto"`) | staging and production | Scales list reads; access reads pin `first-primary` |
| `PAGES_BUCKET` (`bridge-pages-<env>`) | `bridge-cloud`, `bridge-pages` | Snapshots, versions, preview cards, assets. Add a CORS rule for `PAGES_ORIGIN` before A13 |
| `PAGE_ROOM`, `OWNER_CATALOG` | `bridge-cloud` (wrangler migration `v4`, A1); bound by `script_name` in `bridge-pages` | Per-page room and per-owner feed |
| `PURGE_QUEUE` | `bridge-pages` (migration `v1`) | Revocation tag batching |
| `PAGES_PURGE?: Service<PublicPages>` | `bridge-cloud` to `bridge-pages` | Optional in dev (logged, skipped); asserted by the production smoke check |
| `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` | `bridge-cloud` | Presigned PUTs; unset answers `503 assets_unavailable` |
| `ARTIFACT_TOKEN_KEY` (+ `_PREV`, by `kid`) | `bridge-cloud` | Encrypts `public_token_ciphertext`; unset, creating or resetting a link answers `503 artifacts_unavailable` |
| `VIEWER_TICKET_KEY` (+ `_PREV`, by `kid`) | `bridge-pages` | Signs the `bridge_web_session`, `bridge_auth` and `bridge_at` cookies; at least 32 characters. The `kid` is a hash of the key, so rotating means setting `_PREV` to the old key for seven days |
| `WORKOS_API_KEY`, `WORKOS_CLIENT_ID` | `bridge-pages` | Trades the AuthKit code and reads a reader's verified email for invites; unset, sign-in answers 503 |
| `SELF` (`props: { internal: true }`) | `bridge-pages` to itself | Purges and the private-page markers; without it (local dev) markers are read from D1 |
| `bridge-viewer-<env>` + zone route `<pages-host>/assets/*` | `cloud/viewer/wrangler.jsonc` | Serves the viewer's built files with caching off |
| `PAGE_TOKEN_KEY` (+ `_PREV`, by `kid`) | `bridge-cloud` | Signs A6 scoped `page_tok` tokens |
| `TURNSTILE_SITE_KEY`, `TURNSTILE_SECRET_KEY` | `bridge-pages` (A12) | Bot gate on abuse reports |
| `ABUSE_REVIEWER_SECRET` | `bridge-cloud` (A12) | Operator triage for personal-account reports |
| `ARTIFACTS_AE` (`bridge_artifacts_<env>`), `ARTIFACTS_ENV` | `bridge-cloud`, `bridge-pages` (A12) | Usage events for the cost report; unset, nothing is written |
| WorkOS redirect URIs | AuthKit dashboard | `https://bridge-pages-staging.agentclash.dev/auth/callback`, `https://bridge-pages.agentclash.dev/auth/callback` |
| `/p/*` query strip | `bridge-pages` zone, or the Worker fallback in R2 | Keeps `?utm_source` and `?fbclid` from splitting the cache |
| `bridge-sandbox-<env>` + apex domain | Separate Worker (A9) | Serves the interactive block relay. Staging deploys to workers.dev; production is not deployed until it has an apex domain |
| `HOST_ORIGINS` | `bridge-sandbox` (A9, a var in `sandbox/wrangler.jsonc`) | The viewer origins that may frame the relay and send it a block; anything else is ignored |
| `SANDBOX_ORIGIN` | `bridge-pages` (A9, set by the deploy job from the sandbox's URL) | The relay origin the viewer frames, added to its `frame-src`. Unset or not `https`, HTML blocks render as a notice |

## Limits, abuse and cost (A12)

This is the launch gate for public links (#1468). Turn public links on for
outside people only after every check below passes on staging and the cost
report is pasted on the issue.

### Quotas

Every quota is one conditional SQL statement in D1 (`cloud/src/quotas.ts`).
Never read the count first and write after it, because parallel requests
would both pass the read. A refusal is `402 quota_exceeded`, or `429` for
pending uploads, with `{ resource, limit, used, message }`.

| Owner | Shared pages | Stored bytes (bundles + images) | Pending image uploads |
| --- | ---: | ---: | ---: |
| Person | 200 | 512 MiB | 50 |
| Organization | 2,000 | 5 GiB | 50 |

A row in `owner_quotas` overrides one column for one owner. A null column
keeps the default.

### Rate limits

| Binding | Worker | Key | Limit |
| --- | --- | --- | --- |
| `RL_THEMES` | bridge-cloud | IP (IPv6 by /64), the public list of themes | 120 a minute |
| `RL_PRESIGN` | bridge-cloud | owner | 60 a minute |
| `RL_PUBLISH` | bridge-cloud | artifact | 10 a minute |
| `RL_INVITE` | bridge-cloud | person | 20 a minute |
| `RL_TOKEN_MINT` | bridge-cloud, and bridge-pages' full private check | person | 30 a minute |
| `RL_AUTH` | bridge-pages | IP (IPv6 by /64) | 30 a minute |
| `RL_PUBLIC_MISS` | bridge-pages | IP, cache misses only | 120 a minute |
| `RL_REPORT` | bridge-pages | IP and artifact | 5 a minute |

These are Workers Rate Limiting bindings. They are approximate, counted per
Cloudflare machine, and they lag. Measured on staging in December 2026:

- A limit of 10 refused at call 12, and a limit of 30 at call 32.
- At 120 a minute, a flood of 1,000 requests in 3.8 s was first refused
  somewhere between request 377 and 777.
- Steady traffic at 300 a minute never tripped it.

`RL_TOKEN_MINT` also meters the full private check, which runs only when the
reader has no valid ticket. A staging load run showed why. One signed-in
client that dropped its ticket sent 100 private requests a second, each
running the full D1 check of about 4 queries. Staging D1 answered `D1 DB is
overloaded`, and 15% of requests failed. That database also serves sync and
telemetry.

So treat the limits as speed bumps. For a hard ceiling on a hostile IP, add a
WAF rate-limiting rule on the zone. The database quotas above are exact and
stay the real brake on storage.

### Abuse reports

The Report link on a public page opens `/p/<token>/report`, which carries a
Turnstile check. Setup per environment:

1. In Cloudflare Turnstile, create a widget for the pages host (Managed
   mode).
2. Set `TURNSTILE_SITE_KEY` as a var and `TURNSTILE_SECRET_KEY` as a secret
   on bridge-pages. Optionally set `REPORT_IP_SALT`. Without it, the reporter
   hash is keyed with `VIEWER_TICKET_KEY`.
3. Set `ABUSE_REVIEWER_SECRET` (at least 32 characters) on bridge-cloud, and
   triage with `scripts/cloud-abuse-triage.mjs`.

Org reports go to that organization's console (A11).

Staging may use Cloudflare's test keys:

- site key `1x00000000000000000000AA`;
- secret `1x0000000000000000000000000000000AA`, which always passes;
- secret `2x0000000000000000000000000000000AA`, which always fails.

### Spending alerts and the Durable Object caveat

- In the Cloudflare dashboard, under Billing, Notifications, set usage
  notifications at **50%** and **80%** of the monthly budget for Workers,
  Durable Objects, D1 and R2 on the production account.
- A Durable Objects spending limit is account-wide. When it trips, Cloudflare
  pauses new requests to **every** Durable Object class in the account, not
  just artifacts: `OwnerStore`, `CompanionHub`, `OrgTelemetry`, `PageRoom`,
  `OwnerCatalog` and `PurgeQueue`. Sync, the companion app and telemetry stop
  with it.
  - Keep staging and production on separate Cloudflare accounts where
    possible, so a staging load test cannot pause production.
  - Set any hard cap well above the normal baseline.
- The everyday brakes are elsewhere:
  - the exact per-owner quotas;
  - `s-maxage=30` caching of public pages, so a viral link is served from
    cache;
  - `PurgeQueue` batching purges;
  - rooms that sleep. `cloud/test/hibernation-guard.test.ts` fails CI if a
    room, the owner catalog or the purge queue keeps a timer, accepts a
    socket outside the hibernation API, or leaves an alarm set once idle.

### Measuring cost

The `ARTIFACTS_AE` Analytics Engine dataset (`bridge_artifacts_<env>`)
records one point per event, and only where Worker code runs:

- `public_cache_miss`
- `private_view`
- `private_ticket_mint`
- `report_submit`
- `bundle_publish`
- `asset_commit`
- `ws_connect`
- `snapshot_compact`

A public page served from Workers Cache never runs our code, so it leaves no
event. Cached hits still bill as Workers requests (R1), so the report counts
them from zone analytics.

```bash
CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=... \
  node scripts/cloud-cost-report.mjs --env production --days 7
```

The token needs Account Analytics read and Zone Analytics read. The report
prints:

- edge requests to `/p/` by cache status;
- the events above, with the ticket reuse rate and the public origin ratio;
- the top 20 owners by uploaded bytes;
- usage and estimated USD for Workers, Durable Objects, D1 and R2.

Prices are list prices before allowances, so the total is an upper bound.
Every price is a flag.

### Load proof

```bash
node scripts/cloud-load.mjs public --url https://bridge-pages-staging.agentclash.dev \
  --token <public token> --rate 1000 --seconds 300 --settle 240 \
  --script bridge-pages-staging --cloud-script bridge-cloud-staging --d1 <staging D1 id>
node scripts/cloud-load.mjs private --url ... --artifact <art_id> --cookie-file <file>
```

The script refuses any host without a `staging` label, and always refuses
production. `--mix` picks the traffic.

- **`clean`** sends only the bare URL: the viral case. It must be over 99%
  `HIT`.
- **`both`** sends half the requests with random `utm_source`, `fbclid` and
  `ref` query strings.
  - The Worker answers those with one 301 to the bare path (R2). From a
    single client they turn to 429 once `RL_PUBLIC_MISS` catches up.
  - That limit also catches the same client's clean requests when the
    30-second cache entry expires. The refill is a miss, so it meets the
    client's own exhausted limit and gets a 429 (never cached) until the
    window passes. Other readers refill the entry normally, because the
    limit is per IP.
  - So in `both`, a clean request passes when it is a `HIT` or that 429.

With Cloudflare credentials, the script also reads the window's Worker CPU
quantiles, Durable Object requests and D1 reads from GraphQL.

Measured on the staging preview Workers on 2026-12-19, from one client:

| Run | Result |
| --- | --- |
| Clean, 1,000/s for 300 s | 299,990 of 299,991 `HIT` (one client-side network error); p50 16.6 ms, p99 28.7 ms; the Worker ran 11 times in the window, about one refill every 30 s; 0 Durable Object requests |
| Both, 1,000/s for 300 s | Junk half: 13,709 × 301 then 135,588 × 429; no 5xx; Worker CPU p95 659 us |
| Private with a ticket, 100/s for 60 s | 5,999 × 200; p50 22.4 ms; Worker CPU p95 1.37 ms; D1 at background level |
| Private without a ticket, 100/s for 60 s | With no per-person limit on the full check: 888 × 500 (`D1 DB is overloaded`). With a 120-a-minute limit (`RL_TOKEN_MINT` is stricter, at 30): 0 × 500, 5,078 × 429, D1 read queries down from 26,533 to 4,642 |
| 60 idle sockets on one room for 180 s, "ping" every 15 s | 720 of 720 pongs; the room was billed 0 s active for the two minutes of the hold |

## Out of scope for the epic

Custom domains per organization, a public gallery, billing plans (A12 builds
the quota mechanism only), end-to-end encryption (D7), Durable Object region
hints, and mobile editing (the iPhone app opens artifact links read only once
A4 ships).
