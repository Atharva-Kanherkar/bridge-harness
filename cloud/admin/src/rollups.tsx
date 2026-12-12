import type { ReactNode } from "react";
import { Switch } from "@/components/ui/switch";
import { Tip } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import type { Attribution, RepositoryRow, TeamUsageFigures, TeamUsageRow } from "./api";
import { AppLink } from "./ui";
import { fillOf, formatCost, formatCount, formatTokens, harnessName } from "./usage";

/**
 * Parts shared by the Team usage and Repositories screens (#1433): the
 * attribution switch, the harness mix bar, the teams table, and the card and
 * section frames the other usage screens draw with.
 */

/** The attribution in the address, so a link keeps it: `?by=current` or nothing. */
export function attributionOf(search: string): Attribution {
  return new URLSearchParams(search).get("by") === "current" ? "current" : "recorded";
}

export const attributionQuery = (attribution: Attribution) => (attribution === "current" ? "?by=current" : "");

/** Puts the attribution in the address without a navigation. */
export function rememberAttribution(attribution: Attribution): void {
  window.history.replaceState(null, "", `${window.location.pathname}${attributionQuery(attribution)}`);
}

export const teamHref = (orgId: string, teamId: string, attribution: Attribution) =>
  `/${orgId}/teams-usage/${encodeURIComponent(teamId)}${attributionQuery(attribution)}`;

export const repositoryHref = (orgId: string, repo: string) => `/${orgId}/repositories/${repo.split("/").map(encodeURIComponent).join("/")}`;

/** Failed tool calls as a share of all of them, with the counts. */
export function failureRate(row: Pick<RepositoryRow, "tool_calls" | "tool_failures">): string {
  const calls = row.tool_calls ?? 0;
  if (calls === 0) return "No tool calls";
  const failures = row.tool_failures ?? 0;
  return `${Math.round((failures / calls) * 100)}% (${formatCount(failures)} of ${formatCount(calls)})`;
}

export const personHref = (orgId: string, personId: string) => `/${orgId}/people/${encodeURIComponent(personId)}`;

export function AttributionSwitch({ value, onChange }: { value: Attribution; onChange: (next: Attribution) => void }) {
  return (
    <div className="flex items-center gap-2 self-end pb-1.5">
      <Switch checked={value === "current"} aria-labelledby="attribution-label" onCheckedChange={(next) => onChange(next ? "current" : "recorded")} />
      <Tip label="Off: work stays with the team the person was in when it was recorded. On: everything counts for today's teams, for planning a reorg.">
        <span id="attribution-label" className="text-ui">
          Attribute by current teams
        </span>
      </Tip>
    </div>
  );
}

export function Section({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) {
  return (
    <section aria-label={title} className="flex flex-col gap-3 rounded-card border border-border p-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-ui font-semibold">{title}</h2>
        {action}
      </div>
      {children}
    </section>
  );
}

export function Card({ label, value, note }: { label: string; value: string; note?: string }) {
  return (
    <div className="rounded-card border border-border px-4 py-3">
      <dt className="text-meta text-muted-foreground">{label}</dt>
      <dd className="mt-1 text-ui font-semibold tabular-nums">{value}</dd>
      {note ? <dd className="text-meta text-muted-foreground">{note}</dd> : null}
    </div>
  );
}

/** Each harness's share of sessions, as a bar, with the counts in words for screen readers. */
export function HarnessMix({ harnesses }: { harnesses: TeamUsageFigures["harnesses"] }) {
  const total = harnesses.reduce((sum, row) => sum + row.sessions, 0);
  if (total === 0) return <span className="text-muted-foreground">None</span>;
  const words = harnesses
    .filter((row) => row.sessions > 0)
    .map((row) => `${harnessName(row.harness)} ${formatCount(row.sessions)}`)
    .join(", ");
  let x = 0;
  return (
    <div className="flex min-w-28 flex-col gap-1" title={words}>
      <div aria-hidden="true" className="h-2 w-full overflow-hidden rounded-full">
        <svg viewBox="0 0 100 2" preserveAspectRatio="none" className="block size-full">
          <rect x={0} y={0} width={100} height={2} className="fill-muted" />
          {harnesses
            .filter((row) => row.sessions > 0)
            .map((row) => {
              const width = (row.sessions / total) * 100;
              const at = x;
              x += width;
              return <rect key={row.harness ?? ""} data-harness={row.harness ?? ""} x={at} y={0} width={width} height={2} className={fillOf(row.harness)} />;
            })}
        </svg>
      </div>
      <span className="sr-only">Sessions by harness: {words}</span>
    </div>
  );
}

const CELL = "px-3 py-2 text-right tabular-nums whitespace-nowrap";

function figureCells(row: TeamUsageFigures, seats: boolean) {
  return (
    <>
      <td className="px-3 py-2">
        <HarnessMix harnesses={row.harnesses} />
      </td>
      <td className={cn(CELL, row.tokens === null && "text-muted-foreground")}>{formatTokens(row.tokens)}</td>
      <td className={cn(CELL, row.billed_microusd === null && "text-muted-foreground")}>
        {row.billed_microusd === null ? "None" : formatCost(row.billed_microusd)}
      </td>
      <td className={cn(CELL, row.api_equivalent_microusd === null && "text-muted-foreground")}>
        {row.api_equivalent_microusd === null ? "None" : formatCost(row.api_equivalent_microusd)}
      </td>
      {seats ? <td className={CELL}>{formatCost(row.seats_microusd ?? 0)}</td> : null}
      <td className={CELL}>{formatCount(row.pressure)}</td>
      <td className={cn(CELL, row.not_reporting > 0 && "font-medium")}>{formatCount(row.not_reporting)}</td>
    </>
  );
}

/**
 * Teams as rows, child teams indented under their parent. `organization`
 * adds the whole organization as a last line. Seats show when the rows
 * carry them, which only org admins' do.
 */
export function TeamTable({
  label,
  orgId,
  rows,
  attribution,
  organization,
}: {
  label: string;
  orgId: string;
  rows: TeamUsageRow[];
  attribution: Attribution;
  organization?: TeamUsageFigures | null;
}) {
  const seats = rows.some((row) => row.seats_microusd !== undefined) || organization?.seats_microusd !== undefined;
  const shown = new Set(rows.map((row) => row.team_id));
  const head = (title: string, note?: string, numeric = true) => (
    <th key={title} scope="col" className={cn("px-3 py-1.5 align-bottom font-normal whitespace-nowrap", numeric && "text-right")}>
      {title}
      {note ? <span className="block text-caption">{note}</span> : null}
    </th>
  );
  return (
    <div className="overflow-x-auto rounded-card border border-border">
      <table aria-label={label} className="w-full text-left text-ui">
        <thead className="text-meta text-muted-foreground">
          <tr className="border-b border-border">
            {head("Team", undefined, false)}
            {head("People", "with usage")}
            {head("Active", "started a session")}
            {head("Harness mix", "sessions", false)}
            {head("Tokens")}
            {head("Billed spend", "API keys")}
            {head("API-equivalent", "not billed")}
            {seats ? head("Seats", "today's members") : null}
            {head("At plan pressure")}
            {head("Not reporting", "14 days")}
          </tr>
        </thead>
        <tbody className="divide-y divide-border">
          {rows.map((row) => {
            const child = row.parent_id !== null && shown.has(row.parent_id);
            return (
              <tr key={row.team_id} data-team={row.team_id}>
                <td className={cn("px-3 py-2", child && "pl-8")}>
                  <AppLink href={teamHref(orgId, row.team_id, attribution)} className="font-medium">
                    {row.name}
                  </AppLink>
                </td>
                <td className={CELL}>
                  {formatCount(row.people)}
                  <span className="block text-meta text-muted-foreground">{formatCount(row.members_now)} members now</span>
                </td>
                <td className={CELL}>{formatCount(row.active_people)}</td>
                {figureCells(row, seats)}
              </tr>
            );
          })}
        </tbody>
        {organization ? (
          <tfoot className="border-t-2 border-border">
            <tr data-team="organization">
              <th scope="row" className="px-3 py-2 text-left font-semibold">
                Whole organization
              </th>
              <td className={CELL}>{formatCount(organization.people)}</td>
              <td className={CELL}>{formatCount(organization.active_people)}</td>
              {figureCells(organization, seats)}
            </tr>
          </tfoot>
        ) : null}
      </table>
    </div>
  );
}

export const PERSON_COUNTS_NOTE =
  "A person in two teams counts fully in each team and once in the organization. A team includes the teams inside it.";
