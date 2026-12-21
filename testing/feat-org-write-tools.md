# Test contract: manage the organization from any agent (#1554)

Locked before implementation. Each line names the test that proves it.

## Proposals never write

- A `bridge-org` write tool reads the current value from Bridge Cloud and stores a proposal; no PATCH, POST or DELETE is sent. `org_changes::tests::a_write_tool_only_proposes_and_shows_before_and_after`, `each_tool_builds_the_console_request`
- No argument (`approved`, `force`, unknown keys) skips the card; an empty or no-op change is refused. `no_argument_skips_the_card`
- The tools never include telemetry erase, record removal, the admin portal, org rename or delete, or seat import. `excluded_routes_are_never_tools`
- At most five proposals wait per chat. `each_tool_builds_the_console_request`

## Approval

- Approve sends the stored request once, to the console's route, with `x-bridge-via: bridge-org` and `x-bridge-chat`; a second approve sends nothing. `approve_sends_the_stored_request_once_stamped_with_the_chat`
- A value that changed since the card was shown is never sent (`moved`). `a_value_that_moved_since_the_card_is_never_sent`
- Declined, expired (10 minutes) and ended-chat proposals send nothing. `declined_expired_and_ended_chats_send_nothing`
- A cloud refusal fails the proposal with its reason. `a_cloud_refusal_fails_the_change_with_its_reason`
- A plan decision approval goes to `decisions/:id:approve`. `a_decision_approval_goes_to_its_route`

## Who gets the tools

- Org owner or admin: every write tool. Team admin: `team_member_add`, `budget_create`. Member: none. A team admin calling `policy_change` gets 403. A worker gets 403. `notes::tool::tests::org_tools_list_for_a_person_in_an_organization_and_refuse_workers`
- The MCP server lists and forwards the write tools. `mcp_apps::org_server::tests::tools_list_has_every_tool_for_a_person_in_an_organization_and_none_otherwise`
- Claude's ask mode lets the write tools through to their card. `org_changes::tests::the_sidecar_lets_every_write_tool_through_to_its_card`

## Card

- Shows the stored change, each value now and after, under the harness's name. `OrgChangeCard.test.tsx`
- Approves once; declines; says when the value moved; shows a failure's reason. `OrgChangeCard.test.tsx`
- Never offers a decision for another chat's change, a gone change, or a read-only view. `OrgChangeCard.test.tsx`
- Only Bridge's own `bridge-org` write tool answer makes a card, in Claude, Codex and OpenCode shapes. `src/transcript/orgChange.test.ts`

## Audit

- An approved change is audited as the person, with `via: "bridge-org"` and `chat_id` in the detail; a person's own change carries no stamp; a malformed stamp is refused. `cloud/test/policy-audit.test.ts`

## Protocol

- `sync/get_org_change` and `sync/decide_org_change` are additive over 1.125. `handshake::tests::org_changes_are_additive_over_1_125`
