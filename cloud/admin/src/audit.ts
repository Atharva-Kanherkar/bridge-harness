/**
 * Every action an audit row may carry, the same list as `AUDIT_ACTIONS` in
 * `cloud/src/audit.ts` (a test reads that file and compares), with what each
 * one means in words.
 */
export const AUDIT_ACTION_LABELS: Record<string, string> = {
  "organization.create": "Created the organization",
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
  "policy.remove_records": "Removed records the policy forbids",
  "audit.export": "Exported the audit log",
  "factory.decision": "Answered, snoozed or escalated a Factory card",
  "runner.token_create": "Created a runner registration token",
  "runner.register": "Registered a runner",
  "runner.revoke": "Revoked a runner",
};

export const AUDIT_ACTIONS = Object.keys(AUDIT_ACTION_LABELS);

/** A UTC day (`YYYY-MM-DD`) as the API's bound: its first moment, or the next day's for `to`. */
export function dayBound(day: string, end: boolean): string | undefined {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return undefined;
  const start = Date.parse(`${day}T00:00:00.000Z`);
  if (Number.isNaN(start)) return undefined;
  return new Date(end ? start + 86_400_000 : start).toISOString();
}
