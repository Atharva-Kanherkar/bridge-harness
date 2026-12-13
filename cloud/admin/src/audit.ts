/**
 * Every action an audit row may carry, the same list as `AUDIT_ACTIONS` in
 * `cloud/src/audit.ts` (a test reads that file and compares), with what each
 * one means in words.
 */
export const AUDIT_ACTION_LABELS: Record<string, string> = {
  "organization.create": "Created the organization",
  "organization.rename": "Renamed the organization",
  "team.create": "Created a team",
  "team.update": "Changed a team's sharing rule",
  "team.rename": "Renamed a team",
  "team.delete": "Deleted a team",
  "team.archive": "Archived a directory team",
  "membership.add": "Added someone",
  "membership.remove": "Removed someone",
  "membership.role_change": "Changed a role",
  "membership.leave": "Left",
  "invitation.create": "Invited someone",
  "invitation.resend": "Sent an invitation again",
  "invitation.revoke": "Cancelled an invitation",
  "records.push": "Changed records",
  "record.share": "Shared a rule with a team",
  "record.lock": "Locked a rule",
  "record.unlock": "Unlocked a rule",
  "device.revoke": "Ended a device's sign-in",
  "owner.delete": "Deleted a person's cloud copy",
  "person.manage": "Started managing someone",
  "person.offboard": "Offboarded someone",
  "directory.event": "Applied a directory change",
  "admin_portal.link": "Opened the WorkOS setup page",
  "policy.update": "Changed the policy",
  "policy.telemetry_changed": "Changed agent telemetry",
  "policy.remove_records": "Removed records the policy forbids",
  "audit.export": "Exported the audit log",
  "artifact.create": "Shared a page as an artifact",
  "artifact.publish": "Published a new artifact version",
  "artifact.version_restore": "Restored an older artifact version",
  "artifact.version_delete": "Deleted an artifact version",
  "artifact.share": "Shared an artifact",
  "artifact.unshare": "Stopped sharing an artifact",
  "artifact.role_change": "Changed a role on an artifact",
  "artifact.invite_create": "Invited someone to an artifact",
  "artifact.invite_accept": "Accepted an artifact invitation",
  "artifact.invite_revoke": "Cancelled an artifact invitation",
  "artifact.link_create": "Turned on an artifact's public link",
  "artifact.link_reset": "Reset an artifact's public link",
  "artifact.link_disable": "Turned off an artifact's public link",
  "artifact.unpublish": "Took down an artifact's link",
  "artifact.takedown": "Took an artifact down",
  "artifact.takedown_clear": "Cleared an artifact takedown",
  "artifact.transfer": "Transferred an artifact at offboarding",
  "artifact.delete": "Deleted an artifact",
  "artifact.expire": "Expired an artifact",
  "artifact.token_mint": "Issued an artifact page token",
  "artifact.token_revoke": "Revoked an artifact page token",
  "artifact.report": "Reported an artifact",
  "artifact.access_request": "Asked for access to an artifact",
  "artifact.access_deny": "Denied a request for artifact access",
  "seat.create": "Added a seat",
  "seat.end": "Ended a seat",
  "seat.change": "Changed a seat's plan or price",
  "seat.import": "Imported seats from a CSV",
  "budget.create": "Set a budget",
  "budget.update": "Changed a budget",
  "budget.archive": "Archived a budget",
  "decision.request": "Asked for a seat change",
  "decision.withdraw": "Withdrew a seat request",
  "decision.approve": "Approved a plan decision",
  "decision.hold": "Held a plan decision",
  "decision.dismiss": "Dismissed a plan decision",
  "decision.run": "Ran the plan rules",
  "decision.settings": "Changed the plan rules",
  "telemetry.content_viewed": "Opened agent text",
  "telemetry.content_searched": "Searched prompts",
  "telemetry.exported": "Exported agent data",
  "telemetry.person_deleted": "Deleted a person's agent data",
  "telemetry.retention_run": "Removed agent data past retention",
  "telemetry.erased": "Erased all agent data",
};

export const AUDIT_ACTIONS = Object.keys(AUDIT_ACTION_LABELS);

/** A UTC day (`YYYY-MM-DD`) as the API's bound: its first moment, or the next day's for `to`. */
export function dayBound(day: string, end: boolean): string | undefined {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return undefined;
  const start = Date.parse(`${day}T00:00:00.000Z`);
  if (Number.isNaN(start)) return undefined;
  return new Date(end ? start + 86_400_000 : start).toISOString();
}
