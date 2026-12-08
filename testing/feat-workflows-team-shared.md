# Workflows P4.3, workflows shared by a team: Test Contract

Contract for #974 (Phase 4 of the Workflows epic, #845), written before any implementation and
reviewed against, not after. A requirement that changes during implementation changes here
first, in its own commit.

P4.3 in one sentence: a team shares one workflow definition, and every member who turns it on
runs it on their own Mac, plan and connectors, under approvals and grants that only they gave.

Phase 1's rule holds for every decision below: a permission is given by a person, for
themselves, and learning or sharing can never grant one.

## Starting point

- Teams, roles and record sharing already exist in Bridge Cloud (`testing/feat-org-teams.md`):
  `sync_owners`, `sync_shared_records`, `can_write_owner`, `records:share`, `drop_departed`.
  The remote Server in #108 is not needed for this slice.
- Approval is one `approved_at` on a revision, with no person (`workflows.rs`, `approve`).
- "Always allow" is stored in `definition.always_allow` (`api::always_allow_tool`, C9 of
  `feat-workflows-phase-1.md`), and the definition is what syncs. Sharing it as it stands
  would share one member's grants with everyone.
- `workflow_run_effects.decided_by` holds `human`, `user`, `policy` or `workflow`, never a
  person.
- The person id available locally is the WorkOS user id in `bridge_account.user_id`, the same
  id Bridge Cloud uses as `personId`.

## Decisions closed by this contract

| # | Question | Decision | Why |
| --- | --- | --- | --- |
| T1 | Whose plan and connectors does a shared run use? | The member who runs it: their Mac, their harness login, their connectors. What a team shares is the definition. Each member turns a shared workflow on for themselves; schedule and event triggers fire for each member who has it on. One run for the whole team waits for the remote runner (#108). | Running on one owner's plan or connectors would let their credentials act for someone else, and #108 keeps keys on the machine that executes. |
| T2 | Is approval per person or per team? | Per person. Approving a revision is stored per `(revision, person)`. Publishing or editing a shared definition approves it for nobody, including the editor's teammates. A widening revision lapses every member's approval separately; a narrowing one keeps each member's own. | A permission is given by a person, for themselves. |
| T3 | Does one member's "always allow" bind the others? | No. "Always allow" moves out of the definition into a per-person grant `(workflow, person, tool identity)`. A shared payload carries no `alwaysAllow`; the desktop strips it before sharing and Bridge Cloud refuses a team or org `workflow` record that has one. `widens()` no longer considers `alwaysAllow`. Personal sync may still carry the person's own grants, because every copy belongs to the same person, but a pull is not the person acting: see "Grants from a pull" under Storage. | Grants in the definition are the one path by which sharing would hand out a permission. |
| T4 | Who receives a write request? | Only the member whose run it is, on the Mac running it. No other member can answer it, and it never moves to another member. | The write acts with that member's connectors. |
| T5 | What happens when nobody answers? | The existing wait applies (24 h, 2 h for event runs), then the run stops with `approval_expired`. There is no auto-approve and no fallback approver. | Unchanged from Phase 1; silence is never consent. |
| T6 | Who is named on a write? | Every effect records `decided_by_person`: the WorkOS id of the person who answered the card or whose grant accepted it. A signed-out device records `local`. A shared workflow cannot run while signed out. | Acceptance: every write in a shared run names the person who approved it. |
| T7 | Where does a shared run's history live, and who may read it? | On the running member's Mac only. Runs, steps, effects and transcripts never sync, and other members cannot open them. Showing a run to others, chosen by the runner per run, is deferred to #108. | A run that touched someone's Slack is that person's data; run sessions already stay out of memory and search (C1). |
| T8 | Who may share or edit a shared workflow? | Sharing follows `records:share`, including `share_requires_approval`. Editing the shared definition follows `can_write_owner`; for everyone else it is read-only, with "Copy to personal". Only project-free workflows can be shared (the existing sync refusals apply). | Same roles as shared taste rules; no new roles (out of scope). |
| T10 | Who is "the person" on a Mac, and what happens to a definition's `alwaysAllow`? | The signed-in person; when signed out, the last person who signed in on this Mac (kept in `bridge_last_person`, which sign-out does not clear), so signing out loses no approval or grant; `local` only if nobody ever signed in here. On sign-in, `local`'s approvals and grants become the signing-in person's (`claim_local`); another person's rows are never claimed, so a second person starts with none. A saved definition's `alwaysAllow` is dropped, not turned into grants: only a card's "Always allow", personal sync, or the migration 128 backfill creates a grant. | Approvals given signed out stay with the person who gave them, and a definition (a repo file, a template, a share) can never hand out a grant. |
| T9 | Removing a member | Before every run of a shared workflow, Bridge refreshes `/v1/me` and confirms membership of the owning team or org. If it cannot be confirmed, the run does not start. When `drop_departed`, a leave or a revoked device forgets an owner, its workflows are deleted from this Mac with their runs, and their active runs stop (step 3 decision: deleted, not switched off). `drop_departed` also runs when no sync collection is on, for a signed-in person with team data here. | Grants are per person, so no other member ever used the removed person's grants; this makes the removed person stop running the team's workflow at once, not after the next 5-minute pass. |

## Storage (migration 128)

- `workflow_approvals(revision_id, person_id, approved_at)`, primary key `(revision_id, person_id)`.
- `workflow_grants(workflow_id, person_id, tool_identity, granted_at)`, primary key
  `(workflow_id, person_id, tool_identity)`.
- `workflow_run_effects.decided_by_person TEXT`.
- `workflows.cloud_owner_id TEXT` (null for personal). `disabled_reason` does not gain
  `owner_left`: a departed owner's workflows are deleted, not switched off (step 3 decisions).
- `bridge_last_person(user_id)`, one row: who last signed in on this Mac (T10). Backfilled
  from `bridge_account`; sign-out never clears it.
- Triggers on `workflow_grants` log the workflow for personal sync, whose `always_allow` is the
  person's own grants. Adding or revoking a grant logs it the same way.
- **Grants from a pull (review fix).** Phase 1 rule: sync never grants a permission without the
  person acting on this Mac. A pulled personal record's `always_allow` may remove this person's
  grants here freely. A tool in it that this person does not already hold here is stored, but it
  is treated as widening: this person's approval of the current revision on this Mac lapses (the
  behaviour main had before this PR, when a pulled `always_allow` addition was a widening
  revision), so nothing runs until they approve again here, where the detail lists their grants.
  A grant also never skips a card unless its person approves the workflow's current revision, so
  a run already going when the pull lands asks instead of using the new grant.
  Rejected alternative, dropping the additions: the person's other Macs hold the fuller list, and
  this Mac's next push (any edit, or the revision the pull itself writes, which the change log
  gathers) would send the narrower list back and silently delete grants the person gave on
  those Macs. Lapsing keeps every copy's list equal (so the pull is an echo) and costs one
  approval, which is how main already behaved.
- **Grants follow write access (review fix).** A grant only means anything for a tool whose
  server the definition grants writes (`write: ask`). When a saved revision (a local save or edit,
  a personal pull or a team pull) no longer lets a tool write, every person's grants for it on
  this Mac are deleted with that revision. A pushed personal record's `always_allow` is filtered
  to tools the definition still lets write, and a pulled record whose `always_allow` names a tool
  without write (or names one twice) drops those entries and applies the rest instead of refusing
  the record, so a stale record from an older build cannot wedge sync.
- **Revoking a grant (review fix).** `workflows/revoke_always_allow` removes one of the current
  person's grants; the detail page offers it next to each tool under "Always allowed by you".
- Backfill: each `approved_at` becomes an approval and each `always_allow` entry becomes a
  grant, under the signed-in person's id or `local`. `approved_at` and `always_allow` stay
  readable for one release and are no longer written.
- Migration 129 (team step): the `workflows` change-log triggers fire only for
  `cloud_owner_id IS NULL`, and the `workflow_grants` triggers only for a personal workflow, so a
  shared workflow's writes and a member's grants on it never enter `sync_local_changes`. Runs,
  effects, steps and transcripts have no trigger at all.

## Wire contract

Protocol bump to 1.90, additive only. Step 1 (local per-person approvals and grants) ships
`approvedByMe` and `myAlwaysAllow`; `approved` answers for the current person too, for older
clients. Step 2 (sharing with a team) bumps to 1.91, additive: the two new methods and the
optional `owner` and `readOnly`.

| Method or field | Change |
| --- | --- |
| `workflows/share_workflow` | New (1.91; named like every other `workflows/*` method rather than `workflows/share`). Params `{ workflowId, teamOwnerId }`, `deny_unknown_fields`. Answers `{ workflowId, teamOwnerId, teamName }`, `workflowId` being the team copy's id. Shares the current revision without grants or approvals. |
| `workflows/copy_workflow_to_personal` | New (1.91). Params `{ workflowId }`. "Copy to personal": saves the current definition as a new personal workflow, approved by nobody, no grants; answers like `save_workflow`. |
| `workflows/revoke_always_allow` | New (1.91, review fix). Params `{ workflowId, toolIdentity }`, `deny_unknown_fields`. Removes the current person's grant for that tool (no-op if absent); answers `WorkflowSnapshot`. Writes no revision and touches no approval. Logs a personal workflow for sync like any grant change; a shared workflow's grants never leave this Mac. |
| `Workflow.owner` | New optional `{ id, kind, name }` for shared workflows (also on `WorkflowSummary`). |
| `Workflow.readOnly` | New optional bool, always sent: true when `can_write_owner` refuses (also on `WorkflowSummary`). |
| `Workflow.approvedByMe` | New. Whether the current person approved the current revision. |
| `Workflow.myAlwaysAllow` | New. The current person's grants; `alwaysAllow` on a definition is ignored for decisions. |
| `WorkflowRunEffect.decidedByPerson` | Deferred past the UI step: there is no effect type on the wire, and the Workflows page shows no effect list (step 4 decisions). Stored in `workflow_run_effects.decided_by_person`; the step that first shows a run's effects adds the effect type with this field and a display name when the person is known. |

## Step 2 decisions (sharing with a team)

- **How a share travels.** `share_workflow` reuses `records:share`, which copies the person's
  personal record into the team. That record carries the person's own grants (personal sync), so
  the desktop cannot strip them from what the cloud copies. Deviation from T3's "the desktop strips
  it before sharing": Bridge Cloud strips `always_allow`/`alwaysAllow` from a `workflow` copy on
  share, and its owner store refuses any team or org `workflow` change that carries a non-empty one
  (`workflow_grants_not_shared`), on share and on direct push alike. The desktop strips them from
  everything it pushes to a team itself (a writer's edit), and ignores them on every pulled shared
  record, so a shared payload can never create a grant on any side. Personal owners still accept
  them.
- **Who may share (review fix).** Sharing a workflow is offered and allowed only into a team the
  person may write (`can_write_owner` after a fresh `/me`: a team admin, or an owner or admin of
  its organization), so whoever shares can always edit and remove what they shared. Anyone else is
  refused before any upload with `orgs::SHARE_NEEDS_WRITE` ("Only a team admin can share
  workflows with this team."), and Bridge Cloud refuses a `workflow` share from a person without
  write in the team with `role_required`, whatever `share_requires_approval` says. The Workflows
  page offers Share only when the person can write at least one team, and its dialog lists only
  those teams. Taste rules keep `records:share`'s rules unchanged.
- **Sharing again updates the team's copy (review fix).** When the team already holds a `workflow`
  record whose `shared_from` names this person's personal owner and this workflow
  (`shared_from.record_id`), sharing pushes the current definition (no grants, `shared_from` kept)
  to that record at the revision this Mac mirrored instead of making a new one, and answers its
  id. Nothing is pushed when the stripped definition equals the mirrored one. A copy this Mac has
  not pulled yet cannot be seen, so a share from two Macs within one pass can still make two
  records; deleting one (below) cleans that up. A rate limit on shares is not added: the
  update-instead-of-copy rule removes the repeat-click case, and the cloud's request limits
  still apply.
- **Refusals before any request.** Sharing needs Workflows sync on, a personal workflow (a team's
  copy cannot be shared again) and the existing portability refusals, worded "cannot be shared"
  (a project-bound workflow is refused). Cloud refusals map like the taste-rule path
  (`approval_required` names a team admin, `source_changed`, `role_required`, `not_found`).
- **Where shared copies live.** Each team or org `workflow` record mirrored in
  `sync_shared_records` becomes a local workflow with the record's id and `cloud_owner_id` set,
  made by one reconcile pass (`cloud_sync::workflows::reconcile_shared`) that runs after a shared
  page that wrote records, after `drop_departed` forgets an owner, after an owner answers 404, and
  after leaving. It arrives off (`synced`), unapproved for everyone, project-free, with no grants;
  an update adds a revision (widening lapses each person's approval, narrowing keeps each); a
  removed record or a forgotten owner deletes the copy like `delete_synced_workflow`, stopping
  its live runs. Personal sync never gathers a shared workflow, a personal tombstone never removes
  one, and a record whose id is held here by another owner is left alone.
- **Unchanged edits push nothing (review fix).** A writer's save whose stripped definition equals
  the mirrored payload's (an edit that only touched `alwaysAllow`, which is dropped) makes no
  request and writes no team revision.
- **Editing.** For a member the definition is read-only: `save` refuses with
  `workflows::SHARED_READ_ONLY`. A writer (`can_write_owner`, and not locked) edits through
  `cloud_sync::edit_shared_workflow`, which pushes the new definition (no grants, `shared_from`
  kept) to the team owner at the revision this Mac saw, then applies it locally through the same
  reconcile; editing approves it for nobody. Deleting it follows the same rule (see "Deleting a
  shared workflow" below): a writer removes it for the team, a member is refused
  (`SHARED_NOT_DELETABLE`: turn it off or leave the team). Approving, enabling and
  "always allow" stay per person and are always allowed for a member.
- **Deleting a shared workflow (review fix).** A person who may write its owner
  (`can_write_owner`, and the record is not locked) deletes it for the whole team: Bridge pushes
  a tombstone for the record at the revision this Mac saw, then drops the mirrored record and
  the local copy through the reconcile, stopping its live runs. Every other member's next pass
  removes their copy the same way. A member's delete stays refused with `SHARED_NOT_DELETABLE`
  (Bridge Cloud refuses their tombstone on role too). This replaces "refused for everyone".
- **Who sees a shared copy on this Mac (review fix, replaces "open for step 3").** A team or
  org workflow is visible and usable only while someone is signed in and that signed-in
  person's cached owner list (`sync_owners`, refreshed by every `/me`) holds its owner. Signed
  out, or with a different person signed in (whose list lacks the owner), it is absent from
  `list_workflows`, `get_workflow` and `list_workflow_runs`, and approving, enabling, running
  (manual, schedule, event), "always allow", revoking and `copy_workflow_to_personal` refuse it
  as not existing. Its rows stay in the database, so a sign-out and sign-in of the same person
  loses no run history, and `drop_departed` still deletes it when that person's `/me` no longer
  lists the owner. A pass that ends at `Idle::SignedOut` therefore leaves no team definition
  usable, without a request. Rejected: deleting every shared copy on sign-out, which would cost
  a member their run history on every sign-out, and a deprovisioned session cannot run or copy
  one anyway. A badge whose owner the cached list lacks reads `Team` or `Org`, never the raw
  owner id.

## Step 3 decisions (removing a member)

- **One check, before every start.** `workflow_run::failed_for_membership` runs inside the runner
  for every claimed run (manual, schedule, event, catch-up, a queued or quota-held run trying
  again), after the plan check and before the connector check and the slot, so it is the last
  thing before an agent can start. A personal workflow (`cloud_owner_id` null) returns at once:
  no token, no request. For a shared one it calls `cloud_sync::orgs::membership_refusal`, which
  asks `/v1/me` on the run's own thread with the store unlocked.
- **The check is short and does not block sync (review fix).** The `/me` request uses an 8 s
  timeout (connect 5 s), not the pass's 30 s, and is made without `sync.exclusive()`: the sync
  lock is taken only for the database write that refreshes the owner list (`sync_owners`), so a
  slow cloud never holds the share dialog, the owners list or a pass behind a run. An
  unreachable cloud or a 429/5xx answer is asked once more after 1 s before the run fails, so
  one blip does not skip a daily run.
- **Fails closed, once.** The run starts only when `/me` lists the owner as a team or org of the
  signed-in person. Otherwise it is settled `failed` with `failure_code = "membership_unconfirmed"`
  and a summary that says why (signed out, no address, offline, a cloud error, a refused sign-in,
  someone else signed in, or "You are no longer a member of ..."). It is not retried beyond the
  one retry above; the next trigger asks again. T6 (no shared run while signed out) is this
  check.
- **Settled before the copy goes (review fix).** When `/me` answers but no longer lists the owner,
  the run is settled `failed` (`membership_unconfirmed`, "You are no longer a member of <team>")
  and published, carrying the whole run, before `sync_owners` runs `drop_departed`, which then
  deletes the copy with its runs. The open run view keeps the last run it was sent, so the
  person reads the failure and its sentence, and when the workflow disappears (a
  `workflows/changed` after which `list_workflows` no longer holds it) it says the workflow is no
  longer on this Mac and offers no Stop, Continue in chat or approval actions. The run is not
  kept in the database: T7 is unchanged (history stays on the runner's Mac and never syncs) and
  the "deleted, not switched off" cost below stands.
- **Deleted, not switched off.** A forgotten owner's workflows are deleted with their runs,
  effects and private folder, and their live sessions are stopped after commit, as step 2 does
  for a removed record. A switched-off copy (`owner_left`) was rejected: it would keep the team's
  definition on a departed member's Mac, against offboarding in `feat-org-teams.md` (a membership
  that ends drops that owner's records, as it already does for shared rules and memories), and
  "Copy to personal" on it would let a removed member keep running the team's workflow. The cost,
  accepted: the member loses this Mac's run history of that workflow. A revoked device now
  reconciles workflows too, so it keeps no team workflow either.
- **`drop_departed` with every collection off.** A pass with nothing on still returns before any
  request (`Idle::NothingOn`) unless the signed-in person has team data here
  (`cloud_sync::store::has_team_data`: a team or org owner cached or synced for them, or a
  mirrored shared record, shared memory or shared workflow of one of those owners; review fix:
  every check is scoped to the person, so another person's leftover team data on this Mac makes
  no request for someone who never joined a team). Then it asks `/v1/me` only (no device
  registration, no managed-account gate, no pull or push), runs `drop_departed`, and answers
  `Synced`, so the worker comes back on the normal 5-minute timer. This narrows the "no
  collection on: no request" rule of `feat-cloud-sync.md` for team members only: signed out, no
  address, or never in a team still means zero requests, and once the last team is gone the next
  pass is back to none. Where the two conflict, privacy wins: no request for anyone without team
  data.

## Step 4 decisions (the Workflows page)

- **Badge.** A shared workflow shows `Team · <name>` or `Org · <name>` in the list and on its
  detail, drawn like a shared taste rule's badge. A personal workflow shows none.
- **Read-only and deleting.** `readOnly` hides Edit. Delete is shown on a shared workflow only
  when it is not `readOnly` (a writer), and its dialog says it removes the workflow from the team
  for every member; a member sees no Delete. "Copy to personal" is offered on every shared
  workflow; it calls `copy_workflow_to_personal` and opens the copy, which is the person's own,
  unapproved and without grants.
- **Approval wording.** On a shared workflow the button reads "Approve for me", and the detail
  says that approving it is for that person only. Whether it shows is decided by `approvedByMe`
  (`approved` only for an older daemon). "Always allowed by you" lists `myAlwaysAllow` only; a
  definition's `alwaysAllow` is never shown. Each listed tool has a small remove control that calls
  `revoke_always_allow`.
- **Share with team.** Offered on a personal workflow when the person can write at least one team
  (team admin, or owner or admin of its organization); the dialog lists only those teams.
  The teams are read (`sync/list_cloud_owners`) only while Workflows sync is on, so with sync off
  the page asks Bridge Cloud nothing. A dialog picks the team. Refusals show as one plain
  sentence: core's sentence as written, the portability reason kept whole ("cannot be shared: it
  is tied to a local project"), and a raw Bridge Cloud code (`approval_required`,
  `role_required`, `source_changed`, `policy_*`, `not_found`) mapped to core's wording.
- **Membership failure.** A run with `failure_code = "membership_unconfirmed"` reads "You're no
  longer a member of <team>, or Bridge couldn't confirm it. Sign in and try again.", with core's
  summary (the specific reason) under it and no raw code.
- **Approver name on each write: deferred.** The Workflows page shows no list of effects: a
  run's writes appear only as the transcript's tool calls and approval cards, and there is no
  effect type on the wire. So `decidedByPerson` stays stored in core only, no protocol change is
  made in this step, and test 12's "approver name on each write" moves to the step that first
  shows a run's effects.

## Tests

| # | Case | Level |
| --- | --- | --- |
| 1 | B's always-allow grant does not skip A's write card on the same shared workflow. | Rust |
| 2 | A's approval does not let B's copy run; B's copy arrives off and unapproved. | Rust |
| 3 | A widening shared revision lapses A's and B's approvals separately; narrowing keeps both. | Rust |
| 4 | `share_workflow` sends no `alwaysAllow`; a project-bound workflow is refused. | Rust |
| 5 | Bridge Cloud refuses a team `workflow` record carrying `alwaysAllow`. | Cloud vitest |
| 6 | Every executed effect of a shared run has `decided_by_person`; a card answer records the answering person. | Rust |
| 7 | A write request is never answerable from another person's device or id. | Rust |
| 8 | A removed member cannot start a run (membership refresh fails closed); an active run stops when the owner is forgotten; the workflow is deleted with its runs; a personal workflow's run makes no request. | Rust |
| 9 | `drop_departed` runs with every collection off. | Rust |
| 10 | Runs, effects and transcripts of a shared workflow never enter the sync outbox. | Rust |
| 11 | Backfill of migration 128 keeps existing personal workflows approved and their grants intact. | Rust |
| 12 | Workflows page: team badge, read-only definition, "Approve for me", own grants only, share dialog, membership failure text (approver name on each write deferred, see step 4 decisions). | Vitest (jsdom) |
| 13 | A pulled personal record that adds a grant lapses this person's approval on this Mac and the grant skips no card until re-approved; one that removes a grant removes it, approval kept. | Rust |
| 14 | A saved revision (local or pulled, personal or team) that takes a tool's write away deletes every person's grant for it; a push filters `always_allow` to writable tools; a pulled record with stale entries applies the rest. | Rust |
| 15 | `revoke_always_allow` removes only the caller's grant and logs a personal workflow; the detail page's remove control calls it. | Rust (bridged) + Vitest (jsdom) |
| 16 | A removed member's run is settled `failed` with the membership sentence and published before `drop_departed` deletes the copy; the open run view keeps it and says the workflow left this Mac. | Rust + Vitest (jsdom) |
| 17 | Sharing again updates the team's existing copy (no push when unchanged); a member without write is refused before any upload and is offered no Share; a writer's delete pushes a tombstone and removes the copy, a member's is refused. | Rust + Cloud vitest + Vitest (jsdom) |
| 18 | Signed out, or another person signed in: shared copies are not listed, cannot be read, run or copied; the same person signing in again sees them with their runs. A badge without a cached owner reads `Team`. | Rust |
| 19 | The membership check makes its request without the sync lock, uses a short timeout, and retries an unreachable cloud once. | Rust |
| 20 | A writer's edit that leaves the stripped definition unchanged makes no push; `has_team_data` ignores another person's team data. | Rust |

Before the PR: `cargo mutants` on `workflow_run.rs`, `workflows.rs` and
`cloud_sync/workflows.rs`, and a fuzz target over shared workflow payloads and grant lookups.

## Out of scope

One run for the whole team, sharing a run with others, billing, and roles beyond those in
`feat-org-teams.md`.
