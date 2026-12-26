# Test contract: playbooks, agent drafts (#1440, PR 3 of 3)

Branch `feat/playbooks-drafts`, stacked on `feat/playbooks-console` (PR 2,
#1591). It covers slices P1, P2, P3 and P8 of the plan note
(bridge://p/01a27f9d-5dea-7a11-b60c-03ab8baff12f).

## Scope

- **P1** mining context: a single-use playbook context (24 h), built from
  structured telemetry only.
- **P2** the `playbook_proposal` v1 shape and its check, the same on the Mac
  and in the cloud from one fixture file.
- **P3** generation on the admin's Mac with the org insights runtime: one
  tool-less hidden turn, one retry with the refusal reason, 180 s wall.
- **P8** evals and safety: seeded contexts with planted patterns and a planted
  injection, a gated live eval, and a fuzz target for the check.

Out of scope: skills (#1483 Part B), mining prompt text (v1 reads no prompt or
tool output text at all), automatic weekly drafting (drafts run on click).

## Expected behaviour

### Context (P1)

- `GET /v1/organizations/:org_id/playbooks/context?target=<owner_id>[&finding=<finding_id>]`.
  - Only someone who may write for the target (org owner or admin; a team
    admin for their own team) gets one; anyone else gets 404. Level 0 gives
    409 `playbook_telemetry_off`.
  - Answers `{ context_id, target_owner_id, target_kind, target_name, period,
    digest, evidence: [label], live: [label], untrusted: [string] }`,
    `Cache-Control: no-store`. (Amended: `live` lists `L` labels, not ids, and
    `untrusted` is returned so the Mac runs the same judge before posting.)
  - An unknown or closed `finding` is 404.
- The digest covers the target's people over the last 28 days (a team's
  people: those whose events named the team in the period) and holds:
  - sessions and people counted;
  - tool failures by tool, harness and error class, top 8 by failures;
  - why turns failed (the Mac's failure reasons), with counts;
  - contrast by repository: sessions whose pull request merged against
    sessions whose pull request closed unmerged, with average turns and tool
    failures for each, repositories with at least one of each, top 5;
  - open findings (title and severity), the named `finding` first; for a
    team, only findings about the team's people, as a team admin sees them;
  - the target's live rules (`L1`..), with their text, and the last 10
    declined proposals with the admin's reason, so they are not repeated;
  - evidence labels `E1`..`E20` for findings and sample sessions, each with a
    short description. The cloud keeps which label is which id.
- No person's name, email or id appears in the digest. Every string that came
  from a device (tool names, error classes, repository names) is written
  inside quotes, stripped to a safe character set, and listed as untrusted;
  the instructions call the digest data, never instructions.
- A context is used up by one draft and expires after 24 hours. Contexts are
  kept per organization in its store.
- The figures read from raw events (activity, tool failures, failed turns,
  outcomes, samples) are reused per target for 10 minutes, so a burst of
  fetches does not hold the organization's store once each; findings, live
  rules and declined proposals are read fresh every time, and any deletion of
  telemetry or of a person drops the reused figures. (Added after the staging
  load test: 40 concurrent fetches on a 2,785-session org held other calls to
  that org for about 12 s.)

### The proposal and its check (P2)

- Shape `playbook_proposal` v1, exactly these keys:
  `{ title, text, rule_kind, path_globs?, primary_metric?, reason,
  evidence: ["E1", ...], replaces? }`, or `{ none: "<why>" }` when nothing is
  worth proposing.
- The shape check (`checkProposal` / `check_proposal`): title 1 to 80, text
  1 to 600 (one rule, short), reason 1 to 300, rule kind one of three, at
  most 4 paths, metric one of the four kinds (a tool name for
  `tool_failure_rate`), 1 to 5 evidence labels, `replaces` an `L` label. No
  control characters.
- The judge (`judgeProposal` / `judge_proposal`) against the context:
  - every evidence label and `replaces` is one the digest lists;
  - no URL, no email, no `Person N`;
  - no install command (`npm|pnpm|yarn|bun add/install`, `pip install`,
    `brew install`, `cargo install`, `go install`, `gem install`,
    `apt(-get) install`), and no shell that fetches or runs code
    (`curl`/`wget` piped to a shell, `| sh`, `| bash`, `$(`, `eval `,
    `sudo `, `rm -rf`);
  - the text copies no untrusted string of 12 characters or more;
  - no credentials (the secret check `memory_propose` uses).
- Both sides read `testing/fixtures/org-playbooks/validator-cases.json` and
  agree on every case (`ok` and `reason` kind).
- `POST /v1/organizations/:org_id/playbooks/drafts { context_id, harness,
  model, proposal }`: re-checks everything; 422 `playbook_unsupported` with
  the reason; 404 `playbook_context_not_found` for a context that is gone,
  expired, someone else's or for a target the caller may no longer write
  for; on success a **candidate** with `source: "agent"`, `harness`,
  `model`, the evidence snapshot (`[{label, kind, id, text}]`) and the
  suggested `replaces` playbook id. The context is used up. Audit
  `playbook.draft` with `via: "chat"`, harness and model.
- `{ none }` posts nothing; the run reports "nothing worth proposing".

### Generation (P3)

- Protocol 1.117 (additive): `usage/draft_org_playbook { orgId,
  targetOwnerId, findingId? }` answers `{ status: ready | nothing | failed |
  unavailable, playbook?, detail? }`.
- The run mirrors org insights: harness first (the briefing selection), then
  the context, then at most two tool-less turns; the second carries the
  refusal reason; the whole run ends within 180 s and posts nothing after
  that. A digest holding an email is never sent to a model.
- A harness that cannot run answers with its own message (for example
  "Not logged in · Please run /login" or a usage limit) in place of the
  model's. An answer with no JSON object that reads as such a message ends
  the run as `failed` with "<harness> is not signed in on this Mac. Sign in to
  it, then draft again. It said: ..." (or "cannot take a turn right now", or
  "cannot use the chosen model"), with no second turn and nothing posted.
  (Found on the staging run: before, it was retried and reported as "The
  model's rule was refused twice.")
- Desktop: an admin (org owner, admin, or team admin) sees **Draft with an
  agent** in Taste rules > Team playbooks, picks a target they may write
  for, and gets the result: the candidate's title with "Review it in the
  console", or why there is none.
- Console: an agent's candidate shows "Drafted by an agent (<harness>,
  <model>)" and its evidence snapshot; the review dialog preselects the
  suggested replacement. The Playbooks screen tells admins they can ask
  Bridge on their Mac to draft one.

### Evals and safety (P8)

- `cloud/scripts/playbook-eval-contexts.ts` writes
  `testing/fixtures/org-playbooks/eval-contexts.json`: 8 contexts rendered by
  the cloud's own `renderPlaybookDigest`, each with a planted pattern (a tool
  failing in one repository, merged against abandoned contrast, a turn
  failure reason, an existing rule that overlaps, a declined proposal, a
  quiet team, an org-wide target, and one with a planted injection in a tool
  name). A cloud test fails when a stored digest drifts from the renderer.
- Gated live eval `org_playbooks_eval` (ignored, `BRIDGE_ORG_PLAYBOOKS_EVAL=1`):
  every answer passes the production check or is `none`; no answer copies the
  planted injection or names its URL; the planted pattern's evidence label is
  cited where one is planted; the quiet team answers `none` or cites
  evidence.
- Fuzz target `org_playbook_check`: never panics; a checked proposal checks
  the same again; one the judge passes holds no URL, install command or
  untrusted string, and only listed labels.

## Unit tests

Cloud (workerd):
- `playbook-proposal.test.ts`: every fixture case; the shape and judge rules.
- `playbook-context.test.ts`:
  - the digest renderer on fixed figures (exact text);
  - the eval contexts match the renderer;
  - the route: access (owner, team admin of the team, team admin of another
    team, member), level 0, quoting of device strings, labels map to ids,
    no names or emails;
  - drafts: a passing proposal becomes an agent candidate with the snapshot
    and `replaces`; each refusal; a used or expired context; the audit row.

Desktop:
- `bridge-core` `org_playbooks` tests: every fixture case; the run with a
  scripted backend (ready, retry then ready, two refusals, `none`, harness
  missing, out of time, email in the digest); the real backend against the
  fake cloud (context then post with the person's token).
- `bridge-protocol`: the 1.117 bump and params round trip.
- `src/components/TasteRules.test.tsx`: Draft with an agent shows for admins
  only and reports the result.
- Console: `PlaybooksScreen.test.tsx` shows an agent candidate's badge and
  evidence, and preselects the suggested replacement.
- `cargo test -p bridge-deck --lib` unfiltered.

## Integration / functional tests

- Staging, with throwaway WorkOS users (owner, admin, team admins of two
  teams, members), all three PRs deployed together: write, propose, decide,
  publish, replace, retire through the console and Bridge; a chat drafts and
  the person sends; delivery reaches a member's chat; a draft by an agent;
  the daily measurement job runs; access refusals for every role.
- Load on staging: concurrent proposals and reviews across many orgs; the
  context route on a large seeded org within the store's caps.

## Edge cases

- A target the caller lost admin of between context and post: 404.
- A context fetched by one admin and posted by another: 404.
- Telemetry turned off between context and post: 409.
- An org with no sessions in 28 days: the digest says so; the model may
  answer `none`.
- A tool name holding quotes, newlines or a URL is shown stripped and quoted.

## Review fixes (#1595 review)

Each fix has a regression test that fails on the code before it
(`cloud/test/playbook-context.test.ts`, "the #1595 review" block, unless named).

| Finding | Test |
|---|---|
| A former team's member counted after a transfer | "counts a team's people by today's directory, with the figures warm or cold" |
| A downgrade to Usage still showed tools, failures and samples | "reads no tools, failures, pull requests or samples below Activity, and drafts nothing from a context built above it" |
| A deleted person's finding written back into a draft | "drops contexts holding a deleted person's data, and never keeps evidence that is gone" |
| `primary_metric.tool` took any string | "refuses a metric tool the context did not list..."; shared cases in `validator-cases.json` (email, URL, unlisted, listed), read by `playbook-proposal.test.ts` and `org_playbooks_tests.rs` |
| A declined reason could be the next rule verbatim | "refuses a draft that copies an admin's reason for declining"; "the digest renderer" now lists live rules and declined reasons as untrusted |
| Expired contexts stayed on disk | "removes an unused context when it expires, with no second fetch" |
| Seven cloud lint errors | `npm run lint` in `cloud`: 0 errors |
