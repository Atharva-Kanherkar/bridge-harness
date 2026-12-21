# Contract: shared skills on the Mac (#1483 Part B, PR 3 of 3)

Locked before implementation. The cloud routes are PR 2 (`testing/feat-team-skills-cloud.md`).

## Protocol (minor 1.125, additive)

| Method | Params | Result |
|---|---|---|
| `skills/list_shared_skills` | `{ ownerId }` | `SharedSkillList { ownerId, disabled, skills }` |
| `skills/preview_shared_skill_publish` | `{ skillId, ownerId }` | `SharedSkillPublishPreview` with a `confirmationId` |
| `skills/publish_shared_skill` | `{ confirmationId }` | `SharedSkill` |
| `skills/remove_shared_skill` | `{ ownerId, recordId }` | `SharedSkillList` |

- Every result is typed in `bridge-protocol`; none goes in `DEFERRED_RESULTS`.
- A shared skill's id is `shared:<ownerId>:<recordId>`. `skills/preview_skill_change` takes that id for install, update, rollback and uninstall, and `skills/execute_skill_change` runs it. The preview's `shared` field carries the author, version and every file's text. A 1.123 client never sends such an id.

## Listing

- Each skill: id, record id, owner, name, slug, description, harnesses, author name, `mine`, version, rev, updated, file count, bytes.
- Per harness it can run on: installed, installed version, update available, rollback available, and why it is blocked.
- `updateAvailable` is true only when the installed rev is older than the cloud's. Nothing updates by itself.
- `403 policy_collections_allowed` gives `disabled: true` and no skills, not an error.

## Install (the risky part)

- The preview fetches the skill and checks it again on the Mac:
  - the slug matches `^[a-z0-9][a-z0-9-]{0,63}$`;
  - every path is relative, its segments are `[A-Za-z0-9._-]+` and never `.` or `..`, with at most 8 segments and 200 characters;
  - paths are unique ignoring case, and a top-level `SKILL.md` is present;
  - at most 64 files and 512 KB.
- Any failure refuses the whole skill, and nothing is written.
- Execute writes exactly the bytes the preview showed (kept with the confirmation). It never fetches again.
- The files go to `<harness skill root>/<slug>/`:
  - written into a fresh temporary folder next to it, then renamed into place;
  - no file is made executable;
  - a symlink is never followed or written.
- The receipt at `receipts/<agent>/<slug>.json` gains `shared: { ownerId, recordId, rev, version, name }`. Older receipts still read.
- Refusals:
  - a folder with that slug that Bridge did not install, whether a personal skill or anything else;
  - a slug held by a community skill's receipt, or by another shared skill's receipt.
- An update keeps the installed copy as the rollback copy. Rollback is offered only when that copy exists, and swaps it back. (A rollback that finds no copy removes the install.) Uninstall removes only the folder and receipt Bridge made, and its rollback copy.
- Uninstall and rollback need no cloud call.

## Publish

- Only a Personal skill can be published, to a team or organization owner the person belongs to.
- The preview lists every file that would upload, with its size, and every file left out, with why:
  - hidden;
  - a symlink;
  - not text (invalid UTF-8 or a NUL byte).
- The preview refuses over 64 files, over 512 KB, a slug a teammate already shared on that owner, and shared skills turned off by policy.
- The slug is the folder name in lowercase, with every other character made `-`. The name is the `name:` frontmatter, or the folder name. Harnesses are the ones it is installed for on this Mac.
- When the person already shared that slug there, publish updates it (`PUT` with `base_rev`).
- Publish sends exactly the previewed files. A confirmation is single-use and expires in 5 minutes.
- Cloud refusals come back as plain sentences: stale, `slug_taken`, `too_many_skills`, `payload_too_large`, policy, and not a member.

## UI (Skills page)

- The Catalog menu adds Team and Org when signed in and in a team or organization. A Team picker shows when the person is in more than one team.
- Team and Org rows show the name, description, author, version, harnesses and "Update available". Install, Update, Rollback, Remove from this Mac, and Remove from team (shown to the author or an admin) go through a confirm dialog.
- The install dialog shows every file's text and the line "Written by a teammate. Bridge has not reviewed it."
- Personal rows get "Share with team" and "Share with org". The dialog shows the destination, every file and size, and what is left out.
- States: loading, empty ("Nothing shared here yet"), shared skills turned off by the organization, and error.
- Mocks in `src/api.ts`. Hand types in `src/types.ts` only for core DTOs; wire types come from the generated protocol.

## Tests

- Core (`skill_marketplace` shared tests, temp HOME):
  - path validation, including `../x`, `/x`, `a\b`, `.`, a case clash, 9 segments and a missing `SKILL.md`;
  - an install writes the files and the receipt, with nothing executable;
  - a personal-folder clash and a community-receipt clash;
  - update detection, update then rollback, rollback of a first install, uninstall;
  - the publish bundle: hidden files, symlinks and binaries left out, the limits, slug derivation.
- Cloud client against the fake cloud:
  - list (with `mine` and policy off), publish (POST), republish (PUT with base_rev), remove;
  - preview then execute installs from the cloud copy;
  - a refused slug.
- Protocol: params round-trip, strictness, the minor test, regenerated artifacts.
- Frontend (`SkillMarketplace.test.tsx`, mock mode): Team tab rows, empty, policy off, the install dialog showing file text, and the publish dialog listing files.
- Live (B6, B7): two throwaway staging accounts against a preview Worker with PR 2. A publishes from the UI and B installs from the UI. Then a fresh Claude chat and a fresh Codex chat on B use the skill. Screenshots go in the PR.

## Review fixes (locked before the code)

- An install refuses any hidden path part (`.env`, `.git/config`, `a/.claude/settings.json`, `...`); Bridge Cloud refuses the same.
- A symlink or file where Bridge installed the skill's folder is reported blocked, never installed.
- An installed shared skill stays visible and removable: a harness the author dropped still shows (with no update), and every receipted shared skill is in the Personal list with Remove, which needs no cloud.
- The install preview says "Markdown only" only when every file is plain Markdown, and otherwise names the files an agent may run. The file list opens SKILL.md and those files first, marked.
- A rollback whose kept copy is gone previews as a removal.
- Install and rollback copy first, then rename; a failed receipt write puts every folder back and leaves no temporary folder. A receipt whose folder was deleted reinstalls fresh.
- Sharing: a large binary is left out, not fatal; over 64 files or 2,048 entries stops early; at most 100 left-out entries are listed; the 512 KB limit counts the JSON Bridge Cloud stores; a name is cut at 80 UTF-16 units; the description comes from the uploaded SKILL.md, and the folder picked matches the Personal list.
- At most 16 previews wait for a Confirm.
- A list answer without `skills` is an error. An admin's list with sharing off says `disabled`, and Share is refused before upload.
- A share goes out only as the person who previewed it.
- UI: only the latest team's list or error shows; an organization admin can remove from a team page and no unknown role can; a failed share offers Preview again.
- Second review: a dropped harness shows only when Bridge's copy is there or blocked, and the page never offers it an install. With sharing off, an admin gets Remove only, and the core refuses an install of a skill read while sharing is off. Remove and a first-install rollback never delete a symlink or file where the folder was; they forget Bridge's record. Shared installs stay out of suggestions and capabilities. Every list request, remove and account change takes a ticket; only the newest answer lands. The publish walk reads at most one entry past its limit and peeks binaries with a bounded read.
