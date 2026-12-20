import { createElement, type ReactNode } from "react";
import { cn } from "@/lib/utils";
import type { CloudOwner, WorkflowOwner, WorkflowRunStatus } from "../../protocol/generated/protocol";
import { runStatusLabel, type Tone } from "./format";
import { RUN_STATUS_GLYPH } from "./glyphs";
import { errorMessage, friendlyError } from "../../errors";

const TONE_DOT: Record<Tone, string> = {
  ok: "bg-success",
  warn: "bg-warning",
  bad: "bg-destructive",
  idle: "bg-muted-foreground/40",
};

export function Dot({ tone }: { tone: Tone }) {
  return <span aria-hidden className={`h-1.5 w-1.5 shrink-0 rounded-full ${TONE_DOT[tone]}`}/>;
}

export function RunStatus({ status, className }: { status: WorkflowRunStatus; className?: string }) {
  const glyph = RUN_STATUS_GLYPH[status];
  return <span className={cn("flex shrink-0 items-center gap-2 text-ui text-foreground", className)}>
    {createElement(glyph.icon, { size: 15, strokeWidth: 1.6, "aria-hidden": true, className: cn("shrink-0", glyph.tint) })}{runStatusLabel(status)}
  </span>;
}

export function Note({ children, role, className }: { children: ReactNode; role?: "status"; className?: string }) {
  return <div role={role} className={cn("rounded-control bg-foreground/6 px-4 py-3 text-ui leading-relaxed text-foreground", className)}>{children}</div>;
}

export function ErrorNote({ message }: { message: string | null | undefined }) {
  if (!message) return null;
  return <p role="alert" className="mt-4 rounded-control bg-destructive/10 px-4 py-3 text-ui text-destructive">{message}</p>;
}

export const errorText = (reason: unknown, fallback = "Something went wrong with the workflow. Try again.") => friendlyError(reason, fallback);

export function ownerLabel(owner: WorkflowOwner | null | undefined): string | null {
  if (!owner) return null;
  const kind = owner.kind === "org" ? "Org" : "Team";
  const name = owner.name.trim();
  return name ? `${kind} · ${name}` : kind;
}

export function OwnerBadge({ owner }: { owner: WorkflowOwner | null | undefined }) {
  const label = ownerLabel(owner);
  if (!label) return null;
  return <span className="max-w-full shrink-0 rounded-sm border border-foreground/14 px-1.5 text-caption wrap-anywhere font-medium text-foreground/75">{label}</span>;
}

export function membershipFailureText(owner: WorkflowOwner | null | undefined): string {
  const name = owner?.name.trim() || "the team";
  return `You're no longer a member of ${name}, or Bridge couldn't confirm it. Sign in and try again.`;
}

const ORG_WRITERS = new Set(["org_owner", "org_admin"]);

export function writableTeams(owners: CloudOwner[]): CloudOwner[] {
  const orgWriter = new Set(owners.filter(owner => owner.kind === "org" && ORG_WRITERS.has(owner.role) && owner.orgId).map(owner => owner.orgId));
  return owners.filter(owner => owner.kind === "team"
    && (owner.role === "team_admin" || ORG_WRITERS.has(owner.role) || (owner.orgId != null && orgWriter.has(owner.orgId))));
}

const SHARE_REFUSALS: Array<[RegExp, string]> = [
  [/\bapproval_required\b/, "Sharing with this team requires a team admin."],
  [/\brole_required\b/, "You do not have permission to share workflows with this team."],
  [/\bsource_changed\b/, "The workflow changed in Bridge Cloud. Sync Workflows and try sharing again."],
  [/\bpolicy_collections_allowed\b/, "Your organization does not allow sharing workflows."],
  [/\bpolicy_personal_sync\b/, "Your organization turned off personal sync for this account."],
  [/\b(?:record_)?not_found\b/, "That workflow or team could not be found in Bridge Cloud."],
];

export function shareErrorText(reason: unknown): string {
  const raw = errorMessage(reason ?? "");
  const portability = /Workflow ".*?" cannot be shared: [^\n]+/.exec(raw);
  if (portability) return portability[0];
  for (const [pattern, message] of SHARE_REFUSALS) if (pattern.test(raw)) return message;
  return friendlyError(reason, "Couldn't share this workflow with the team.");
}
