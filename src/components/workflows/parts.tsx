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

/** How a run stands: its icon, tinted, then the word in page ink. */
export function RunStatus({ status, className }: { status: WorkflowRunStatus; className?: string }) {
  const glyph = RUN_STATUS_GLYPH[status];
  return <span className={cn("flex shrink-0 items-center gap-2 text-ui text-foreground", className)}>
    {createElement(glyph.icon, { size: 15, strokeWidth: 1.6, "aria-hidden": true, className: cn("shrink-0", glyph.tint) })}{runStatusLabel(status)}
  </span>;
}

/** One line set apart from the page: a reason, a wait, what started a run. */
export function Note({ children, role, className }: { children: ReactNode; role?: "status"; className?: string }) {
  return <div role={role} className={cn("rounded-control bg-foreground/6 px-4 py-3 text-ui leading-relaxed text-foreground", className)}>{children}</div>;
}

export function ErrorNote({ message }: { message: string | null | undefined }) {
  if (!message) return null;
  return <p role="alert" className="mt-4 rounded-control bg-destructive/10 px-4 py-3 text-ui text-destructive">{message}</p>;
}

/** What a person reads when a workflow action fails: one plain sentence, never the raw error. */
export const errorText = (reason: unknown, fallback = "Something went wrong with the workflow. Try again.") => friendlyError(reason, fallback);

/** Who shares a workflow, as "Team · Engineering" or "Org · Acme"; null for a personal one. */
export function ownerLabel(owner: WorkflowOwner | null | undefined): string | null {
  if (!owner) return null;
  const kind = owner.kind === "org" ? "Org" : "Team";
  const name = owner.name.trim();
  return name ? `${kind} · ${name}` : kind;
}

/** The team or organization a shared workflow belongs to, drawn like a shared taste rule's. */
export function OwnerBadge({ owner }: { owner: WorkflowOwner | null | undefined }) {
  const label = ownerLabel(owner);
  if (!label) return null;
  return <span className="max-w-full shrink-0 rounded-sm border border-foreground/14 px-1.5 text-caption wrap-anywhere font-medium text-foreground/75">{label}</span>;
}

/** What a run stopped by the membership check says, instead of its failure code. */
export function membershipFailureText(owner: WorkflowOwner | null | undefined): string {
  const name = owner?.name.trim() || "the team";
  return `You're no longer a member of ${name}, or Bridge couldn't confirm it. Sign in and try again.`;
}

const ORG_WRITERS = new Set(["org_owner", "org_admin"]);

/**
 * The teams a person may share a workflow with: those whose workflows they
 * can edit and delete afterwards, as core's `can_write_owner` decides (a team
 * admin, or an owner or admin of the team's organization).
 */
export function writableTeams(owners: CloudOwner[]): CloudOwner[] {
  const orgWriter = new Set(owners.filter(owner => owner.kind === "org" && ORG_WRITERS.has(owner.role) && owner.orgId).map(owner => owner.orgId));
  return owners.filter(owner => owner.kind === "team"
    && (owner.role === "team_admin" || ORG_WRITERS.has(owner.role) || (owner.orgId != null && orgWriter.has(owner.orgId))));
}

// Sharing refusals as Bridge Cloud codes them, for a daemon or path that
// passes the code through instead of the sentence core writes for it.
const SHARE_REFUSALS: Array<[RegExp, string]> = [
  [/\bapproval_required\b/, "Sharing with this team requires a team admin."],
  [/\brole_required\b/, "You do not have permission to share workflows with this team."],
  [/\bsource_changed\b/, "The workflow changed in Bridge Cloud. Sync Workflows and try sharing again."],
  [/\bpolicy_collections_allowed\b/, "Your organization does not allow sharing workflows."],
  [/\bpolicy_personal_sync\b/, "Your organization turned off personal sync for this account."],
  [/\b(?:record_)?not_found\b/, "That workflow or team could not be found in Bridge Cloud."],
];

/** Why sharing a workflow failed, as one plain sentence. */
export function shareErrorText(reason: unknown): string {
  const raw = errorMessage(reason ?? "");
  // Why a workflow cannot leave this Mac (a local project, a path, a secret)
  // is the repair, so it is kept whole instead of cut at the colon.
  const portability = /Workflow ".*?" cannot be shared: [^\n]+/.exec(raw);
  if (portability) return portability[0];
  for (const [pattern, message] of SHARE_REFUSALS) if (pattern.test(raw)) return message;
  return friendlyError(reason, "Couldn't share this workflow with the team.");
}
