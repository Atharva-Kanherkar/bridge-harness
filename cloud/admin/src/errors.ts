/**
 * What a refusal from Bridge Cloud means, in words. Codes are the API's stable
 * reasons (`cloud/src`); a code not listed gets the generic line, never the
 * raw code alone.
 */
const MESSAGES: Record<string, string> = {
  unauthorized: "Your sign-in ended. Sign in again.",
  device_revoked: "This session was ended from another device. Sign in again.",
  device_not_registered: "This browser is not signed in to Bridge Cloud yet. Reload the page.",
  role_required: "Your role in this organization does not allow that.",
  not_found: "That is no longer there. Reload to see the current state.",
  directory_managed: "Your company's directory manages this. Change it in your identity provider.",
  team_not_empty: "This team still has child teams or members.",
  team_nesting_limit: "Teams nest one level deep. Pick a top-level team as the parent.",
  invalid_parent: "That parent team is not in this organization any more.",
  last_org_owner: "The organization needs an owner. Make someone else an owner first.",
  already_member: "They are already in this team.",
  not_in_organization: "Only people in the organization can join its teams. Invite them first.",
  invitation_not_found: "That invitation is no longer pending. Reload to see the current list.",
  invitation_accepted: "They already accepted. They join the next time they open Bridge.",
  membership_changed: "That membership changed in the meantime. Reload and try again.",
  policy_changed: "The policy changed while saving. Reload and try again.",
  lock_org_only: "Only the organization's own rules can be locked.",
  record_not_found: "That rule is no longer there. Reload to see the current rules.",
  skill_not_found: "That skill is no longer there. Someone may have removed it already.",
  workos_unavailable: "Sign-in settings are not available for this organization yet.",
  workos_error: "WorkOS did not answer. Try again in a minute.",
  bad_request: "Bridge Cloud could not accept that. Check what you entered and try again.",
  method_not_allowed: "Bridge Cloud could not do that from here.",
  auth_unavailable: "Bridge Cloud could not check your sign-in. Try again in a minute.",
  internal: "Bridge Cloud had a problem. Try again in a minute.",
  busy: "Bridge Cloud is busy taking in agent data. Try again in a few seconds.",
  telemetry_busy: "Bridge Cloud is busy taking in agent data. Try again in a few seconds.",
  already_taken_down: "This page is already taken down. Reload to see the current state.",
  not_taken_down: "This page is not taken down any more. Reload to see the current state.",
  report_resolved: "This report was already resolved. Reload to see the current queue.",
  network: "Bridge Cloud could not be reached. Check your connection.",
  seat_open: "This person already has an open seat for that harness. Change or end that seat instead.",
  seat_ended: "That seat has already ended. Reload to see the current seats.",
  invalid_rows: "Some rows cannot be imported, so nothing was. Check the preview.",
  invalid_file: "That file is not a seat CSV. Download the template and start from it.",
  unsupported_media_type: "Bridge Cloud could not read that file. Pick a CSV file.",
  body_too_large: "That file is too large. Import at most 2,000 seats at a time.",
  budget_exists: "That already has a budget. Edit it instead.",
  budget_target_forbidden: "Only org owners and admins set organization and team budgets.",
  finding_resolved: "That is already over, so it needs nothing.",
  decision_closed: "This has already been decided. Reload to see the queue.",
  decision_pending: "You already have an open request for this harness. Withdraw it first.",
  person_left: "This person is no longer in the organization, so no seat can open for them.",
  budget_secrets_unavailable: "Slack and webhook alerts are not set up on this Bridge Cloud yet. Use email for now.",
  insight_secrets_unavailable: "Slack and webhook digests are not set up on this Bridge Cloud yet. Use email for now.",
};

export const GENERIC_MESSAGE = "That did not work. Try again, or reload the page.";

export function messageFor(code: string): string {
  return MESSAGES[code] ?? GENERIC_MESSAGE;
}
