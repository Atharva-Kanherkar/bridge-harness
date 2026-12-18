import { useEffect, useMemo, useState } from "react";
import { SelectField } from "@/components/ui/select";
import { SkeletonRegion, SkeletonRows } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import type { OutcomeFigures, Outcomes } from "../api";
import type { ScreenProps } from "../Console";
import { AppLink, Heading, Notice } from "../ui";
import { formatCost, formatCount, harnessName, RANGES, type Range, rangeOf } from "../usage";
import { Card } from "./OverviewScreen";

/**
 * Outcomes (Team Dashboard 17): what the agent work turned into. Pull requests
 * Bridge linked to sessions, how many merged and how fast, what each merged
 * one cost (billed and API-equivalent apart, never added), and what Bridge
 * reviews found on them. Per team, repository and harness, never per person.
 */
export function OutcomesScreen({ api, org }: ScreenProps) {
  const [days, setDays] = useState<Range>(30);
  const range = useMemo(() => rangeOf(days, Date.now()), [days]);
  const key = JSON.stringify({ org: org.id, ...range });
  const [shown, setShown] = useState<{ key: string; value: Outcomes } | null>(null);
  const [error, setError] = useState<{ key: string; value: unknown } | null>(null);
  const admin = org.role === "org_owner" || org.role === "org_admin";

  useEffect(() => {
    let live = true;
    api.outcomes(org.id, range).then(
      (value) => {
        if (!live) return;
        setShown({ key, value });
        setError(null);
      },
      (failure: unknown) => live && setError({ key, value: failure }),
    );
    return () => {
      live = false;
    };
  }, [api, org.id, range, key]);

  const stale = shown !== null && shown.key !== key;
  const activeError = error?.key === key ? error.value : null;
  const filters = (
    <SelectField
      label="Range"
      size="sm"
      className="w-36"
      value={String(days)}
      options={RANGES.map((value) => ({ value: String(value), label: `Last ${value} days` }))}
      onChange={(value) => setDays(Number(value) as Range)}
    />
  );

  return (
    <section aria-labelledby="outcomes-title" className="flex flex-col gap-4">
      <Heading
        id="outcomes-title"
        title="Outcomes"
        description="What agent work turned into: pull requests linked to sessions, how many merged, and what each merged one cost."
        action={filters}
      />
      <Notice error={activeError} />
      {shown === null ? (
        activeError ? null : (
          <SkeletonRegion label="Outcomes">
            <SkeletonRows rows={6} />
          </SkeletonRegion>
        )
      ) : shown.value.state === "needs_activity" ? (
        <p className="text-ui text-muted-foreground">
          Outcomes needs the Activity level: Bridge links pull requests to sessions only from Activity.{" "}
          {admin ? <AppLink href={`/${org.id}/policy`}>Raise it in Policy</AppLink> : "An org owner or admin can raise it."}
        </p>
      ) : (
        <div className={cn("flex flex-col gap-4", stale && "opacity-60")} aria-busy={stale}>
          <Tiles totals={shown.value.totals} />
          {shown.value.totals.prs === 0 ? (
            <p className="text-ui text-muted-foreground">No pull requests were linked to agent sessions in this range.</p>
          ) : (
            <>
              <Table
                label="By team"
                first="Team"
                rows={shown.value.by_team.map((row) => ({ id: row.team_id, name: row.name ?? "Deleted team", figures: row }))}
                empty="No linked pull request carried a team."
              />
              <Table label="By repository" first="Repository" rows={shown.value.by_repo.map((row) => ({ id: row.repo, name: row.repo, figures: row }))} />
              <Table
                label="By harness"
                first="Harness"
                rows={shown.value.by_harness.map((row) => ({ id: row.harness, name: harnessName(row.harness), figures: row }))}
              />
            </>
          )}
          <p className="text-meta text-muted-foreground">
            A pull request counts in the range it was first linked in. Time to merge runs from the first linked session's start to when Bridge saw it merged.
            API-equivalent is subscription use at list API prices and was not billed.
          </p>
        </div>
      )}
    </section>
  );
}

const money = (value: number | null) => (value === null ? "None" : formatCost(value));
const rate = (value: number | null) => (value === null ? "None" : `${Math.round(value * 100)}%`);
const findings = (value: number | null) => (value === null ? "None" : value.toLocaleString("en-US", { maximumFractionDigits: 1 }));

/** Hours under two days, days after. */
export function formatMergeTime(hours: number | null): string {
  if (hours === null) return "None";
  if (hours < 48) return `${hours.toLocaleString("en-US", { maximumFractionDigits: 1 })} h`;
  return `${(hours / 24).toLocaleString("en-US", { maximumFractionDigits: 1 })} days`;
}

function Tiles({ totals }: { totals: OutcomeFigures }) {
  return (
    <dl aria-label="Outcome figures" className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
      <Card label="PRs linked" value={formatCount(totals.prs)} />
      <Card label="Merged" value={formatCount(totals.merged)} note={`${formatCount(totals.closed)} closed, ${formatCount(totals.open)} open`} />
      <Card label="Merge rate" value={rate(totals.merge_rate)} />
      <Card label="Median time to merge" value={formatMergeTime(totals.median_hours_to_merge)} />
      <Card label="Billed per merged PR" value={money(totals.billed_per_merged_microusd)} note="API keys" />
      <Card label="API-equivalent per merged PR" value={money(totals.api_equivalent_per_merged_microusd)} note="at list API prices, not billed" />
      <Card label="Findings per reviewed PR" value={findings(totals.findings_per_reviewed)} note={`${formatCount(totals.reviewed)} reviewed by Bridge`} />
    </dl>
  );
}

const CELL = "px-3 py-2 text-right tabular-nums whitespace-nowrap";
const HEAD = "px-3 py-1.5 align-bottom font-normal whitespace-nowrap";

function Table({ label, first, rows, empty }: { label: string; first: string; rows: { id: string; name: string; figures: OutcomeFigures }[]; empty?: string }) {
  const head = (title: string, note?: string, numeric = true) => (
    <th key={title} scope="col" className={cn(HEAD, numeric && "text-right")}>
      {title}
      {note ? <span className="block text-caption">{note}</span> : null}
    </th>
  );
  return (
    <div className="flex flex-col gap-2">
      <h2 className="text-ui font-semibold">{label}</h2>
      {rows.length === 0 ? (
        <p className="text-ui text-muted-foreground">{empty}</p>
      ) : (
        <div className="overflow-x-auto rounded-card border border-border">
          <table aria-label={label} className="w-full text-left text-ui">
            <thead className="text-meta text-muted-foreground">
              <tr className="border-b border-border">
                {head(first, undefined, false)}
                {head("PRs")}
                {head("Merged")}
                {head("Merge rate")}
                {head("Median to merge")}
                {head("Billed per merged", "API keys")}
                {head("API-equivalent per merged", "at list API prices")}
                {head("Findings per reviewed")}
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {rows.map(({ id, name, figures }) => (
                <tr key={id} data-row={id}>
                  <td className="px-3 py-2 font-medium whitespace-nowrap">{name}</td>
                  <td className={CELL}>{formatCount(figures.prs)}</td>
                  <td className={CELL}>{formatCount(figures.merged)}</td>
                  <td className={CELL}>{rate(figures.merge_rate)}</td>
                  <td className={CELL}>{formatMergeTime(figures.median_hours_to_merge)}</td>
                  <td className={CELL}>{money(figures.billed_per_merged_microusd)}</td>
                  <td className={CELL}>{money(figures.api_equivalent_per_merged_microusd)}</td>
                  <td className={CELL}>{findings(figures.findings_per_reviewed)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
