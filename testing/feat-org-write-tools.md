# Test contract: manage the organization from any agent (#1554)

Locked before implementation. Each line names the test that proves it.

## Proposals never write

- A `bridge-org` write tool reads the current value from Bridge Cloud and stores a proposal; no PATCH, POST or DELETE is sent. `org_changes::tests::a_write_tool_only_proposes_and_shows_before_and_after`, `each_tool_builds_the_console_request`
- No argument (`approved`, `force`, unknown keys) skips the card; read-only `version`, invalid policy values, owner-only policy changes by non-owners, directory-managed targets, deeper team nesting, invalid emails, sub-cent budgets, ended cancel seats, and empty or no-op changes are refused upfront. `no_argument_skips_the_card`, `policy_validation_rejects_version_bad_values_no_ops_and_owner_only_changes`, `team_scope_directory_limits_and_input_validation_fail_upfront`
- The tools never include telemetry erase, record removal, the admin portal, org rename or delete, or seat import, and chat tool tokens cannot invoke approval or excluded routes. `excluded_routes_are_never_tools`, `notes::tool::tests::chat_tool_tokens_cannot_invoke_org_change_decisions_or_excluded_routes`
- At most five proposals wait per chat. `each_tool_builds_the_console_request`

## Approval

- Approve sends the stored request once, to the console's route, with `x-bridge-via: bridge-org` and `x-bridge-chat` (and `x-bridge-if-policy` for policy changes); a second approve sends nothing. `approve_sends_the_stored_request_once_stamped_with_the_chat`
- A value that changed since the card was shown, including a policy race caught by `x-bridge-if-policy`, is never sent (`moved`). `a_value_that_moved_since_the_card_is_never_sent`, `cloud/test/policy-audit.test.ts`
- Proposals are bound to the signed-in person who created them and cleared on sign-out. `proposals_are_bound_to_the_person_and_cleared_on_sign_out`
- Declined, expired (10 minutes) and ended-chat proposals send nothing; archiving a chat expires its pending proposals permanently even if restored immediately, archived chats cannot create new proposals, and panics during approval clear `in_flight`. `declined_expired_and_ended_chats_send_nothing`, `archiving_a_chat_and_immediately_restoring_it_keeps_proposals_expired`, `in_flight_guard_recovers_after_panic_and_archived_chat_cannot_propose`
- Team references recheck team ID and displayed name on approval and disambiguate duplicate names. `team_references_reject_rename_and_disambiguate_duplicate_names`
- Team admins check membership against the team roster (`GET /v1/owners/:id/members`) and refuse when it is unavailable. `team_admin_checks_team_roster_and_refuses_when_roster_is_unavailable`
- Budget proposals enforce Cloud's `may_create` and `choices` at proposal time and on approval. `budget_proposals_check_cloud_may_create_and_choices`
- Decision approvals display current and proposed plan, custom label and comment, recheck seat details on approval, and direct `new_seat` or unpriced decisions to the console. `decision_approval_shows_plan_label_comment_and_refuses_new_seat`
- Cards name the person as `name (email)`, for team admins too, and the telemetry level by its name; with no readable member list there is no card. `cards_name_the_person_and_the_telemetry_level`, `a_person_is_named_as_fully_as_cloud_can`, `the_scope_reads_the_organizations_own_owner_id`, `cloud/test/orgs.test.ts`
- A cloud refusal fails the proposal with its reason. `a_cloud_refusal_fails_the_change_with_its_reason`

## Who gets the tools

- Org owner or admin: every write tool. Team admin: `team_member_add`, `budget_create`. Member: none. A team admin calling `policy_change` gets 403. A worker gets 403. `notes::tool::tests::org_tools_list_for_a_person_in_an_organization_and_refuse_workers`
- The MCP server lists and forwards the write tools. `mcp_apps::org_server::tests::tools_list_has_every_tool_for_a_person_in_an_organization_and_none_otherwise`
- Claude's ask mode lets the write tools through to their card. `org_changes::tests::the_sidecar_lets_every_write_tool_through_to_its_card`

## Card

- Shows the stored change, each value now and after, under the harness's name. `OrgChangeCard.test.tsx`
- Approves once; declines; says when the value moved; shows a failure's reason. `OrgChangeCard.test.tsx`
- Never offers a decision for another chat's change, a gone change, or a read-only view. `OrgChangeCard.test.tsx`
- Only Bridge's own `bridge-org` write tool answer makes a card, in Claude, Codex, OpenCode and ACP shapes, never on failed/error calls or tool input, and stands alone through `drawnItems` and `groupItems` in every visibility mode. `src/transcript/orgChange.test.ts`

## Audit

- An approved change is audited as the person, with `via: "bridge-org"` and `chat_id` in the detail; a person's own change carries no stamp; a malformed stamp is rejected before any side effects on policies, budgets, decisions or invitations. `cloud/test/policy-audit.test.ts`, `cloud/test/budget-routes.test.ts`, `cloud/test/decision-routes.test.ts`, `cloud/test/orgs.test.ts`

## Protocol

- `sync/get_org_change` and `sync/decide_org_change` are additive over 1.125. `handshake::tests::org_changes_are_additive_over_1_125`
