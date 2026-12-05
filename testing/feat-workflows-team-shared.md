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
| T3 | Does one member's "always allow" bind the others? | No. "Always allow" moves out of the definition into a per-person grant `(workflow, person, tool identity)`. A shared payload carries no `alwaysAllow`; the desktop strips it before sharing and Bridge Cloud refuses a team or org `workflow` record that has one. `widens()` no longer considers `alwaysAllow`. Personal sync may still carry the person's own grants, because every copy belongs to the same person. | Grants in the definition are the one path by which sharing would hand out a permission. |
| T4 | Who receives a write request? | Only the member whose run it is, on the Mac running it. No other member can answer it, and it never moves to another member. | The write acts with that member's connectors. |
| T5 | What happens when nobody answers? | The existing wait applies (24 h, 2 h for event runs), then the run stops with `approval_expired`. There is no auto-approve and no fallback approver. | Unchanged from Phase 1; silence is never consent. |
| T6 | Who is named on a write? | Every effect records `decided_by_person`: the WorkOS id of the person who answered the card or whose grant accepted it. A signed-out device records `local`. A shared workflow cannot run while signed out. | Acceptance: every write in a shared run names the person who approved it. |
| T7 | Where does a shared run's history live, and who may read it? | On the running member's Mac only. Runs, steps, effects and transcripts never sync, and other members cannot open them. Showing a run to others, chosen by the runner per run, is deferred to #108. | A run that touched someone's Slack is that person's data; run sessions already stay out of memory and search (C1). |
| T8 | Who may share or edit a shared workflow? | Sharing follows `records:share`, including `share_requires_approval`. Editing the shared definition follows `can_write_owner`; for everyone else it is read-only, with "Copy to personal". Only project-free workflows can be shared (the existing sync refusals apply). | Same roles as shared taste rules; no new roles (out of scope). |
| T10 | Who is "the person" on a Mac, and what happens to a definition's `alwaysAllow`? | The signed-in person; when signed out, the last person who signed in on this Mac (kept in `bridge_last_person`, which sign-out does not clear), so signing out loses no approval or grant; `local` only if nobody ever signed in here. On sign-in, `local`'s approvals and grants become the signing-in person's (`claim_local`); another person's rows are never claimed, so a second person starts with none. A saved definition's `alwaysAllow` is dropped, not turned into grants: only a card's "Always allow", personal sync, or the migration 124 backfill creates a grant. | Approvals given signed out stay with the person who gave them, and a definition (a repo file, a template, a share) can never hand out a grant. |
| T9 | Removing a member | Before every run of a shared workflow, Bridge refreshes `/v1/me` and confirms membership of the owning team or org. If it cannot be confirmed, the run does not start. When `drop_departed` or a leave forgets an owner, its workflows are switched off with reason `owner_left` and their active runs stop. `drop_departed` also runs when no sync collection is on. | Grants are per person, so no other member ever used the removed person's grants; this makes the removed person stop running the team's workflow at once, not after the next 5-minute pass. |

## Storage (migration 124)

- `workflow_approvals(revision_id, person_id, approved_at)`, primary key `(revision_id, person_id)`.
- `workflow_grants(workflow_id, person_id, tool_identity, granted_at)`, primary key
  `(workflow_id, person_id, tool_identity)`.
- `workflow_run_effects.decided_by_person TEXT`.
- `workflows.cloud_owner_id TEXT` (null for personal) and `disabled_reason` gains `owner_left`
  (the reason lands with the team step).
- `bridge_last_person(user_id)`, one row: who last signed in on this Mac (T10). Backfilled
  from `bridge_account`; sign-out never clears it.
- Triggers on `workflow_grants` log the workflow for personal sync, whose `always_allow` is the
  person's own grants; a pulled list replaces that person's grants here.
- Backfill: each `approved_at` becomes an approval and each `always_allow` entry becomes a
  grant, under the signed-in person's id or `local`. `approved_at` and `always_allow` stay
  readable for one release and are no longer written.
- Migration 125 (team step): the `workflows` change-log triggers fire only for
  `cloud_owner_id IS NULL`, and the `workflow_grants` triggers only for a personal workflow, so a
  shared workflow's writes and a member's grants on it never enter `sync_local_changes`. Runs,
  effects, steps and transcripts have no trigger at all.

## Wire contract

Protocol bump to 1.82, additive only. Step 1 (local per-person approvals and grants) ships
`approvedByMe` and `myAlwaysAllow`; `approved` answers for the current person too, for older
clients. Step 2 (sharing with a team) bumps to 1.83, additive: the two new methods and the
optional `owner` and `readOnly`.

| Method or field | Change |
| --- | --- |
| `workflows/share_workflow` | New (1.83; named like every other `workflows/*` method rather than `workflows/share`). Params `{ workflowId, teamOwnerId }`, `deny_unknown_fields`. Answers `{ workflowId, teamOwnerId, teamName }`, `workflowId` being the team copy's id. Shares the current revision without grants or approvals. |
| `workflows/copy_workflow_to_personal` | New (1.83). Params `{ workflowId }`. "Copy to personal": saves the current definition as a new personal workflow, approved by nobody, no grants; answers like `save_workflow`. |
| `Workflow.owner` | New optional `{ id, kind, name }` for shared workflows (also on `WorkflowSummary`). |
| `Workflow.readOnly` | New optional bool, always sent: true when `can_write_owner` refuses (also on `WorkflowSummary`). |
| `Workflow.approvedByMe` | New. Whether the current person approved the current revision. |
| `Workflow.myAlwaysAllow` | New. The current person's grants; `alwaysAllow` on a definition is ignored for decisions. |
| `WorkflowRunEffect.decidedByPerson` | Deferred to the UI step: there is no effect type on the wire yet. Stored now in `workflow_run_effects.decided_by_person`; the UI step adds the effect type with this field and a display name when the person is known. |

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
- **Editing.** For a member the definition is read-only: `save` refuses with
  `workflows::SHARED_READ_ONLY`. A writer (`can_write_owner`, and not locked) edits through
  `cloud_sync::edit_shared_workflow`, which pushes the new definition (no grants, `shared_from`
  kept) to the team owner at the revision this Mac saw, then applies it locally through the same
  reconcile; editing approves it for nobody. Deleting a shared workflow here is refused for
  everyone (`SHARED_NOT_DELETABLE`): turn it off or leave the team. Approving, enabling and
  "always allow" stay per person and are always allowed for a member.
- **Open for step 3.** Shared copies are not hidden from a second person signing in on the same
  Mac; the membership refresh before every run (T9) is what stops them running.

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
| 8 | A removed member cannot start a run (membership refresh fails closed); an active run stops when the owner is forgotten; the workflow is off with `owner_left`. | Rust |
| 9 | `drop_departed` runs with every collection off. | Rust |
| 10 | Runs, effects and transcripts of a shared workflow never enter the sync outbox. | Rust |
| 11 | Backfill of migration 124 keeps existing personal workflows approved and their grants intact. | Rust |
| 12 | Workflows page: team badge, read-only definition, "Approve for me", own grants only, approver name on each write. | Vitest (jsdom) |

Before the PR: `cargo mutants` on `workflow_run.rs`, `workflows.rs` and
`cloud_sync/workflows.rs`, and a fuzz target over shared workflow payloads and grant lookups.

## Out of scope

One run for the whole team, sharing a run with others, billing, and roles beyond those in
`feat-org-teams.md`.
