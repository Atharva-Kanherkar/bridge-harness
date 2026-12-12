# feat/team-dashboard-sessions: Test Contract

Team Dashboard 8 (issue #1432, epic #1424): the sessions explorer and the
session timeline. Builds on TD2 (#1426, the store and the session list), TD3
(#1427, events at levels 2 to 4) and TD4 (#1428, who may read what).

Level names: 1 Usage, 2 Activity, 3 Prompts, 4 Transcripts. "May read
content" is `mayReadContent` from TD4: the person in scope, and either the
caller themselves or a caller whose access has `content`.

## Functional Behavior

Store (`OrgTelemetry`, additive schema):

- **S1.** Index `events_session_at (person_id, session_id, at, event_id)` and
  FTS5 table `events_fts(body, event_id UNINDEXED)`. The schema pin is
  updated; nothing existing changes.
- **S2.** A `prompt` event with non-empty text is indexed in `events_fts` in
  the same transaction that stores it, whether its text is inline or in R2.
  Nothing else is indexed. `events_fts` always equals a recount of stored
  prompts with text (the rollup property test covers it).
- **S3.** Prompts stored before S2 are indexed once, at the first search:
  inline ones from the row, long ones read from R2 and decrypted. A prompt
  already indexed is not indexed twice. One whose body does not open is
  skipped.
- **S4.** `timeline` returns one session's events in `(at, event_id)` order,
  a page at a time, with a cursor on the last `(at, event_id)`. It leaves out
  `presence.minute` and `quota.reading`. It returns no text.
- **S5.** `eventText` returns the text of one event only when that event
  belongs to the named person and session; otherwise null.
- **S6.** `search` matches prompt text with FTS5. The caller's terms are each
  quoted, so `"`, `*`, `NEAR`, `:` and column filters are plain words and
  never a syntax error. It returns event id, session id, person id, time and
  a snippet with the matches marked, newest first, a page at a time, limited
  to the given people and day range.

Routes (all under `/v1/organizations/:org_id/telemetry`, same 404 as TD4 for
anyone without access):

- **S7.** `GET sessions` takes `person_id`, `team` (that team and every team
  inside it, within the caller's scope, else 404), `harness`, `repo`
  (case-insensitive), `text=1` (only sessions with text the caller may read)
  and `sort=started|cost|duration`, always largest first; an unknown cost or
  a session that never ended sorts last. Each row carries the person's name
  and their teams (team admins see only teams in their scope, as on People)
  and `duration_ms` (null until ended). The cursor is bound to its sort.
  Existing callers (`person_id`, `called_model`) behave as before.
- **S8.** `has_text` appears on a row only when the caller may read that
  person's content and the organization's level is 3 or more.
- **S9.** `GET sessions/:session_id/events?person_id&cursor&limit`: 404 for a
  session out of scope, unknown, or ambiguous without `person_id`. Limit 1 to
  1000, default 500. Rows by the organization's current level:
  - level 1: `session.started`, `session.ended`, `turn.usage` only;
  - level 2 adds `tool.completed`, `approval.decided`, `pr.linked` with
    their details;
  - `prompt` rows from level 3, `reply` and `tool.io` rows from level 4, and
    only for a caller who may read that person's content. A text row says
    whether it has text; the text itself is never in this response.
  A session of more than 2,000 events comes back over several pages, every
  event once, in order.
- **S10.** `GET sessions/:session_id/text?event_id&person_id`: 404 unless
  the session is in scope, the caller may read the person's content, the
  event belongs to that session, its kind's level is at or below the current
  level (prompt 3, reply and tool I/O 4) and it has text. Otherwise it
  writes exactly one `audit_events` row `telemetry.content_viewed`
  (actor = caller, target kind `person`, target id = the person, detail
  `{ session_id, event_id, kind }`) and then returns
  `{ event_id, kind, text }` with `Cache-Control: no-store`. A refused
  request writes no row. A text that cannot be read (body gone, key gone)
  is a 404 and writes no row.
- **S11.** `GET search?q&from&to&cursor&limit`: 404 below level 3. `q` is 1 to
  200 characters with at least one word. It searches only people whose
  content the caller may read: org admins everyone; team admins with
  `org_and_team_admins` their subtree and themselves; everyone else
  themselves. Each query writes exactly one `telemetry.content_searched` row
  (target kind `organization`, detail `{ q, hits }`) before answering, with
  `Cache-Control: no-store`. A next page is a new query and writes a new
  row. Results carry the person's name.
- **S12.** A secret the device replaced with `[secret:sec_…]` is not found by
  searching its original value, nor any piece of it.
- **S13.** Both actions are in `AUDIT_ACTIONS` and documented in
  `cloud/README.md`.

Console (`cloud/admin`):

- **S14.** Nav "Sessions" after People, for everyone who can open the
  organization. A member sees only their own sessions and no person or team
  filter.
- **S15.** The list shows started, person, teams, harness, repository, turns,
  tokens beside estimated cost, tool calls with failures, denials, duration
  and whether text was captured. Filters for person (admins), team (admins
  and team admins), harness, repository and "Only with text", and a sort
  (newest, cost, duration) are sent to the server. "Load more" pages. A row
  opens the timeline.
- **S16.** At level 3 and above a prompt search box appears for callers who
  may read some content. It says searches are recorded in the audit log.
  Results show the snippet with the matches marked (as text, never HTML) and
  open the session.
- **S17.** `/{org}/sessions/{session_id}?person={id}` is the timeline. A
  header shows person, harness, repository, start, duration, turns, tokens,
  cost, tool calls and denials. Events are grouped by turn; each turn header
  shows model, tokens, cost labelled by billing mode (billed for API key,
  API-equivalent for a subscription, estimated otherwise; unknown when not
  reported) and duration. Tool rows show name, kind, server, outcome,
  duration and error class. Approval and PR rows show their details.
- **S18.** Text rows are collapsed. "Show text" fetches that one event's
  text (one request, so one audit row) and shows it; "Hide text" collapses
  it without another request. A note says opening text is recorded.
- **S19.** Without content rights the timeline shows no text rows and no
  text controls. At level 1 a notice says tools and prompts are not
  recorded at this level.
- **S20.** "Load more events" fetches the next page; turns that span two
  pages stay one group.
- **S21.** The person page's session rows open the timeline.
- **S22.** The audit log names `telemetry.content_viewed` ("Opened agent
  text") and `telemetry.content_searched` ("Searched prompts").

## Edge Cases and Error States

- **E1.** Unknown query keys, a bad cursor, a cursor from another sort, a
  limit out of range, a malformed `event_id`, `q` empty or over 200
  characters: 400 with the field named.
- **E2.** An `event_id` from another session, another person, or another
  organization: 404 and no audit row.
- **E3.** Level lowered from 3 to 1 after prompts were stored: the timeline
  drops text rows, `has_text` disappears, text and search answer 404. Raising
  it again shows them again (nothing was deleted).
- **E4.** A search with no hits still writes its audit row (`hits: 0`).
- **E5.** Text over 2 KB (stored in R2) opens and is searchable like inline
  text.

## Test Approach

- `cloud/test/telemetry-sessions.test.ts` (new), through the Worker: every
  role (org owner, org admin, team admin with and without content rights,
  member, guest, another organization) times levels 1 to 4 for events, text
  and search; one audit row per open and per query and none for refusals;
  2,100-event pagination; list filters, sorts and cursors; S12; FTS
  injection strings; E1 to E5.
- `cloud/test/org-telemetry.test.ts`: schema pin; `events_fts` in the
  rollup recount property; S3 backfill; `timeline` and `eventText` on the
  store.
- `cloud/test/policy-audit.test.ts` keeps failing an action not in the list.
- `cloud/admin/src/screens/SessionsScreen.test.tsx` and
  `SessionTimelineScreen.test.tsx` (new): S14 to S21 against `FakeCloud`.
- `cloud/admin/e2e/run.mjs`: the real Worker in Chromium. Seed sessions at
  level 4 with prompts, replies, tools, an approval, a PR and one session of
  2,100 events; list, filter, sort, open, Show text and see the audit row,
  search and see the audit row, a team admin without content rights sees no
  text controls, level 1 hides tools and text; axe and CSP in dark and light;
  screenshots.

## Acceptance Criteria

- [ ] At level 1 the timeline shows turns and usage only, and the text
      endpoint returns 404.
- [ ] Opening a prompt writes exactly one audit row with viewer, person,
      session.
- [ ] A team admin without content rights sees the timeline without text
      controls.
- [ ] Search never returns sessions outside the caller's scope.
- [ ] A session longer than 2,000 events paginates.
- [ ] `bun run build`, `bun run lint`, `bun run test` green; cloud and
      console suites and `admin:e2e` green.
