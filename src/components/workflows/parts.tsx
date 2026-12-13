import type { ReactNode } from "react";
import type { CloudOwner, WorkflowOwner } from "../../protocol/generated/protocol";
import type { Tone } from "./format";
import { errorMessage, friendlyError } from "../../errors";

export const CHIP = "rounded-full border border-border bg-muted px-2 py-0.5 text-caption text-muted-foreground";

const TONE_CHIP: Record<Tone, string> = {
  ok: "border-success/30 bg-success/10 text-success",
  warn: "border-warning/30 bg-warning/10 text-warning",
  bad: "border-destructive/30 bg-destructive/10 text-destructive",
  idle: "border-border bg-muted text-muted-foreground",
};

const TONE_DOT: Record<Tone, string> = {
  ok: "bg-success",
  warn: "bg-warning",
  bad: "bg-destructive",
  idle: "bg-muted-foreground/40",
};

export function StatusChip({ label, tone }: { label: string; tone: Tone }) {
  return <span className={`inline-flex shrink-0 rounded-full border px-1.5 py-0.5 text-caption font-medium ${TONE_CHIP[tone]}`}>{label}</span>;
}

export function Dot({ tone }: { tone: Tone }) {
  return <span aria-hidden className={`h-1.5 w-1.5 shrink-0 rounded-full ${TONE_DOT[tone]}`}/>;
}

export function Section({ title, children }: { title: string; children: ReactNode }) {
  return <section className="border-t border-border py-4 first:border-t-0 first:pt-0 last:pb-0">
    <h3 className="mb-2 text-caption font-medium text-muted-foreground">{title}</h3>
    {children}
  </section>;
}

export function Card({ children, className = "" }: { children: ReactNode; className?: string }) {
  return <div className={`rounded-panel border border-border bg-card p-4 ${className}`}>{children}</div>;
}

export function ErrorNote({ message }: { message: string | null | undefined }) {
  if (!message) return null;
  return <p role="alert" className="mt-3 rounded-panel border border-destructive/30 bg-destructive/10 px-3 py-2 text-caption text-destructive">{message}</p>;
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
  return <span className="max-w-full shrink-0 rounded-sm border border-border bg-background px-1.5 text-caption wrap-anywhere font-medium text-foreground">{label}</span>;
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
