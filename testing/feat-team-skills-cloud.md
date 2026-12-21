# Contract: shared skills in Bridge Cloud (#1483 Part B, PR 2 of 3)

Locked before implementation. The Mac side (protocol, core, Skills page) is PR 3.

## Routes

All five are under `/v1/owners/:owner_id/skills`, need a registered device, and
work only on a team or organization owner. A personal owner answers
`400 not_shared_owner`. Someone who cannot see the owner gets `404`.

| Route | Who | Answer |
|---|---|---|
| `POST .../skills` | any member of the team or organization (and an org admin on any of its teams) | `201 { skill }`, metadata only |
| `GET .../skills` | any member | `200 { skills: [...] }`, metadata only, newest first |
| `GET .../skills/:id` | any member | `200 { skill }` with `files` |
| `PUT .../skills/:id` | the author, or anyone who can write the owner (team admin, org admin) | `200 { skill }` |
| `DELETE .../skills/:id` | the author, or anyone who can write the owner | `200 { removed: true, id }` |

- A skill id is `skl_` plus 32 hex characters, made by the Worker.
- `PUT` takes `base_rev`. A skill changed since then answers `409 stale` with the current `rev`. The slug never changes (`400 slug_immutable`). `version` goes up by one, and `author_person_id` stays the author's.
- A missing or removed skill answers `404 skill_not_found`.
- A second live skill with the same slug on the same owner answers `409 slug_taken`. A removed skill frees its slug.
- One owner holds at most 200 live skills (`409 too_many_skills`).

## Payload v1

The caller sends `{ name, slug, description, harnesses, files }`, plus `base_rev` on `PUT`. Any other key answers `400`. The Worker adds `author_person_id` and `version`. Stored as collection `skill`, scope `account`, schema version 1.

- `name`: 1 to 80 characters, no control characters.
- `slug`: `^[a-z0-9][a-z0-9-]{0,63}$`.
- `description`: up to 1,024 characters, no control characters except newline.
- `harnesses`: 1 to 3 distinct values from `claude`, `codex`, `opencode`.
- `files`: 1 to 64 entries of `{ path, text }`.
  - A `SKILL.md` at the top is required.
  - `path`: relative, `/`-separated, each segment `[A-Za-z0-9._-]+`, never `.` or `..`, nothing that starts with `/`, no `\`, at most 8 segments and 200 characters.
  - Paths are unique ignoring case, because macOS folders ignore case.
  - `text`: a string with no NUL character. No file mode is ever stored, so nothing arrives executable.
- The whole stored payload is at most 512 KB in UTF-8 (`payload_too_large`). Every other collection keeps 64 KB.

The list returns metadata only: `id, name, slug, description, harnesses, author_person_id, author_name, version, rev, updated_at, file_count, bytes`. `author_name` is the person's directory name, or null.

## Kept apart from sync

- The generic `records:push` refuses any change to `skill` with `reserved_collection`, before the policy check. Other changes in the same push still apply.
- The generic pull (`GET .../records`) never returns a `skill` record, live or removed. Skills neither fill a page nor count toward its 4 MB, `next_after` is the last returned record's `seq`, and `has_more` is never true on an empty page (the Mac stops on one).
- For every other record, a pull answers exactly what a store that never held a skill answers: the same records, once each, in `seq` order, at their latest rev, with pages cut by the same count and byte rules. A Mac that syncs while skills are written, and a new Mac starting from nothing, end up holding the same records.
- `records:share` and record lock/unlock refuse `skill` (`400 reserved_collection`).

## Policy and audit

- An organization policy whose `collections_allowed` leaves out `skill` turns shared skills off:
  - publish and update answer `403 policy_collections_allowed`;
  - list and get answer that to members too, but not to people who can write the owner, so admins can still see and remove what is there;
  - delete is always allowed to the author and to writers.
- Each publish, update and remove writes one `audit_events` row, in the same owner-store transaction as the record: `skill.publish`, `skill.update`, `skill.remove`.
  - The target is the owner.
  - The detail is `{ skill_id, slug, version, file_count, bytes }`. File text is never in the audit.
- The console's audit screen labels the three actions.

## Console

- Policy screen: "Shared skills" (`skill`) joins the collections list.
- A new "Skills" screen for admins lists live skills on the organization and each team it can see: name, slug, owner, author, version, files and size, and updated time. It has a Remove action with a confirmation. There are empty, loading and error states.

## Tests

Worker (`cloud/test/skills.test.ts`):

- Permission matrix:
  - Callers: author, another member, team admin, org admin, a member of another team, a non-member.
  - Actions: publish, list, get, update, delete.
  - A personal owner answers 400.
- Payload: every rule above.
  - Refused: missing `SKILL.md`, `..`, a leading `/`, `\`, case-clash, NUL, 65 files, over 512 KB, an unknown key, a bad slug, an unknown harness.
  - Accepted: exactly 512 KB.
- Update: stale `base_rev`, slug change, version bump, author kept.
- Slug clash, slug freed by a delete, the 200-skill cap.
- A policy that leaves out `skill`: publish 403, member list 403, admin list 200, delete 200.
- Audit rows: action, target and detail, with no file text.
- The generic push refuses `skill` and still applies the rest. The pull leaves out live and removed skills and still pages right. Share and lock refuse `skill`.

Owner store (`cloud/test/owner-store.test.ts`): the pull leaves out excluded collections and the cursor moves past them; summaries read fields without loading payloads.

Owner store under random histories (`cloud/test/owner-store-pull-fuzz.test.ts`): five seeded histories of creates, updates, deletes and re-creates across four collections, with skills mixed in from 10% to 80% of writes and payloads near their limits so pages are cut by bytes. Every page a simulated Mac pulls, at random page sizes from 1 to 500, is checked against a model of the store; a twin store gets the same history without the skills, and both Macs must end up holding the same records.

Console (`cloud/admin`): the Skills screen's list, empty state, error state and remove; the Policy screen showing Shared skills; the audit labels.
