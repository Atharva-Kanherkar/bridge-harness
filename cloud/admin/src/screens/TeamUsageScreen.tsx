import { useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Segmented } from "@/components/ui/segmented";
import { SelectField } from "@/components/ui/select";
import { pendingClass, SkeletonRegion, SkeletonRows } from "@/components/ui/skeleton";
import type { Attribution, BoardMetric, TeamMemberRow, TeamUsagePage } from "../api";
import type { ScreenProps } from "../Console";
import { runsUsage } from "../roles";
import { AttributionSwitch, attributionOf, attributionQuery, PERSON_COUNTS_NOTE, personHref, rememberAttribution, repositoryHref, TeamTable } from "../rollups";
import { TableFrame } from "../TableFrame";
import { AppLink, Figure, Figures, Heading, Notice, Section } from "../ui";
import { formatCost, formatCount, formatPercent, formatTokens, RANGES, type Range, rangeOf } from "../usage";
import { formatMetric, metricValue, TRACK, TrendChart } from "./OverviewScreen";

/**
 * One team's page (#1433): its figures, daily trend, the teams inside it,
 * the repositories it works in and the people it counts. A team admin never
 * sees the names of people who have left their teams; the page says how
 * many are counted without a name.
 */

const METRICS: { value: BoardMetric; label: string }[] = [
  { value: "sessions", label: "Sessions" },
  { value: "tokens", label: "Tokens" },
  { value: "api_equivalent", label: "API-equivalent" },
  { value: "billed", label: "Billed spend" },
];

const PAGE = 50;
const CELL = "px-3 py-2 text-right tabular-nums whitespace-nowrap";
const HEAD = "px-3 py-1.5 text-right font-normal whitespace-nowrap";

const money = (value: number | null) => (value === null ? "None" : formatCost(value));
const memberLabel = (row: TeamMemberRow) => row.name || row.email || row.person_id;

function Kpis({ page }: { page: TeamUsagePage }) {
  const row = page.figures;
  return (
    <Figures label="Key figures">
      <Figure label="People" value={formatCount(row.people)} note={`${formatCount(row.members_now)} members now`} />
      <Figure label="Active people" value={formatCount(row.active_people)} note="Started a session" />
      <Figure label="Sessions" value={formatCount(row.sessions)} />
      <Figure label="Tokens" value={formatTokens(row.tokens)} />
      <Figure label="Billed spend" value={money(row.billed_microusd)} note="API keys" />
      <Figure label="API-equivalent value" value={money(row.api_equivalent_microusd)} note="Subscriptions at list price, not billed" />
      {row.seats_microusd !== undefined ? <Figure label="Seats" value={formatCost(row.seats_microusd)} note="Today's members, over the range" /> : null}
      <Figure label="At plan pressure" value={formatCount(row.pressure)} note="7-day peak of 90% or a 5-hour limit hit" />
      {row.not_reporting === undefined ? null : <Figure label="Not reporting" value={formatCount(row.not_reporting)} note="Managed members, last 14 days" />}
      {row.unpriced_turns > 0 ? <Figure label="Unpriced turns" value={formatCount(row.unpriced_turns)} /> : null}
    </Figures>
  );
}

function Members({ orgId, rows }: { orgId: string; rows: TeamMemberRow[] }) {
  return (
    <TableFrame label="Members" bare>
      <table aria-label="Members" className="w-full text-left text-ui">
        <thead className="text-meta text-muted-foreground">
          <tr>
            <th scope="col" className="px-3 py-1.5 font-normal">
              Person
            </th>
            {["Sessions", "Turns", "Tokens", "Billed spend", "API-equivalent", "Active days", "7-day peak", "5-hour hits"].map((title) => (
              <th key={title} scope="col" className={HEAD}>
                {title}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-border">
          {rows.map((row) => (
            <tr key={row.person_id} data-person={row.person_id}>
              <td className="px-3 py-2">
                <AppLink href={personHref(orgId, row.person_id)} className="font-medium">
                  {memberLabel(row)}
                </AppLink>
                {row.member_now ? null : <span className="block text-meta text-muted-foreground">Not in this team now</span>}
              </td>
              <td className={CELL}>{formatCount(row.sessions)}</td>
              <td className={CELL}>{formatCount(row.turns)}</td>
              <td className={CELL}>{formatTokens(row.tokens)}</td>
              <td className={CELL}>{money(row.billed_microusd)}</td>
              <td className={CELL}>{money(row.api_equivalent_microusd)}</td>
              <td className={CELL}>{formatCount(row.active_days)}</td>
              <td className={CELL}>{formatPercent(row.peak_7d)}</td>
              <td className={CELL}>{row.five_hour_hits === null ? formatPercent(null) : formatCount(row.five_hour_hits)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </TableFrame>
  );
}

function Repositories({ orgId, page }: { orgId: string; page: TeamUsagePage }) {
  return (
    <Section title="Top repositories">
      {page.repositories.length === 0 ? (
        <p className="text-ui text-muted-foreground">No work in a repository in this range.</p>
      ) : (
        <TableFrame label="Top repositories" bare>
          <table aria-label="Top repositories" className="w-full text-left text-ui">
            <thead className="text-meta text-muted-foreground">
              <tr>
                <th scope="col" className="px-3 py-1.5 font-normal">
                  Repository
                </th>
                {["Sessions", "Tokens", "Billed spend", "API-equivalent"].map((title) => (
                  <th key={title} scope="col" className={HEAD}>
                    {title}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {page.repositories.map((row) => (
                <tr key={row.repo}>
                  <td className="px-3 py-2">
                    <AppLink href={repositoryHref(orgId, row.repo)}>{row.repo}</AppLink>
                  </td>
                  <td className={CELL}>{formatCount(row.sessions)}</td>
                  <td className={CELL}>{formatTokens(row.tokens)}</td>
                  <td className={CELL}>{money(row.billed_microusd)}</td>
                  <td className={CELL}>{money(row.api_equivalent_microusd)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableFrame>
      )}
    </Section>
  );
}

export function TeamUsageScreen({ api, org, teamId }: ScreenProps & { teamId: string }) {
  const [days, setDays] = useState<Range>(30);
  const [attribution, setAttribution] = useState<Attribution>(() => attributionOf(window.location.search));
  const [metric, setMetric] = useState<BoardMetric>("tokens");
  const [state, setState] = useState<{ key: string; page: TeamUsagePage; members: TeamMemberRow[] } | null>(null);
  const [error, setError] = useState<{ key: string; value: unknown } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const seq = useRef(0);
  const range = useMemo(() => rangeOf(days, Date.now()), [days]);
  const key = JSON.stringify({ org: org.id, teamId, ...range, attribution });

  useEffect(() => {
    seq.current += 1;
    let live = true;
    api.telemetryTeamUsagePage(org.id, teamId, { ...range, attribution, limit: PAGE }).then(
      (page) => {
        if (!live) return;
        setState({ key, page, members: page.members });
        setError(null);
      },
      (failure: unknown) => live && setError({ key, value: failure }),
    );
    return () => {
      live = false;
    };
  }, [api, org.id, teamId, range, attribution, key]);

  const choose = (next: Attribution) => {
    setAttribution(next);
    rememberAttribution(next);
  };

  const shown = state;
  const stale = shown !== null && shown.key !== key;
  const activeError = error?.key === key ? error.value : null;
  const more = async () => {
    const cursor = shown?.page.next_cursor;
    if (!shown || stale || !cursor || busy !== null) return;
    const at = seq.current;
    setBusy(key);
    try {
      const page = await api.telemetryTeamUsagePage(org.id, teamId, { ...range, attribution, limit: PAGE, cursor });
      if (seq.current !== at) return;
      setState({ key: shown.key, page, members: [...shown.members, ...page.members] });
    } catch (failure) {
      if (seq.current === at) setError({ key, value: failure });
    } finally {
      if (seq.current === at) setBusy(null);
    }
  };

  const page = shown?.page ?? null;
  const label = METRICS.find((item) => item.value === metric)?.label ?? metric;
  const back = (
    <span className="flex flex-wrap gap-4">
      <AppLink href={`/${org.id}/teams-usage${attributionQuery(attribution)}`}>All teams</AppLink>
      {page?.team.parent ? (
        <AppLink href={`/${org.id}/teams-usage/${encodeURIComponent(page.team.parent.id)}${attributionQuery(attribution)}`}>
          {page.team.parent.name}
        </AppLink>
      ) : null}
    </span>
  );
  const filters = (
    <div className="flex flex-wrap items-center gap-3">
      <AttributionSwitch value={attribution} onChange={choose} />
      <SelectField
        label="Range"
        className="w-36"
        value={String(days)}
        options={RANGES.map((value) => ({ value: String(value), label: `Last ${value} days` }))}
        onChange={(value) => setDays(Number(value) as Range)}
      />
    </div>
  );

  return (
    <section aria-labelledby="team-usage-title" className="flex flex-col gap-5">
      <div className="-mb-3 text-ui">{back}</div>
      <Heading
        id="team-usage-title"
        title={page?.team.name ?? "Team"}
        description={
          attribution === "current"
            ? `Agent work of today's members in ${org.name}, whenever it happened.`
            : `Agent work recorded for this team in ${org.name}, and the teams inside it.`
        }
        action={filters}
      />
      <Notice error={activeError} />
      {page === null || shown === null ? (
        activeError ? null : (
          <SkeletonRegion label="Reading the team">
            <SkeletonRows rows={6} />
          </SkeletonRegion>
        )
      ) : (
        <div className="flex flex-col gap-5" aria-busy={stale}>
          {page.level === 0 ? <p className="text-ui text-muted-foreground">Agent telemetry is off, so nobody reports.</p> : null}
          <Kpis page={page} />
          <Section
            title="Daily trend"
            action={<Segmented<BoardMetric> label="Trend metric" className={TRACK} value={metric} options={METRICS} onChange={setMetric} />}
          >
            <TrendChart
              from={page.from}
              to={page.to}
              rows={page.trend.map((row) => ({ day: row.day, harness: row.harness, value: metricValue(row, metric) }))}
              label={label}
              format={(value) => formatMetric(value, metric)}
            />
          </Section>
          {page.children.length > 0 ? (
            <Section title="Teams inside it">
              <TeamTable label="Teams inside it" orgId={org.id} rows={page.children} attribution={page.attribution} />
            </Section>
          ) : null}
          <Repositories orgId={org.id} page={page} />
          {runsUsage(org) ? (
            <Section title="Members">
              {shown.members.length === 0 ? (
                <p className="text-ui text-muted-foreground">Nobody in this team yet.</p>
              ) : (
                <Members orgId={org.id} rows={shown.members} />
              )}
              {page.unlisted > 0 ? (
                <p className="text-meta text-muted-foreground">
                  {formatCount(page.unlisted)} {page.unlisted === 1 ? "person" : "people"} no longer in your teams{" "}
                  {page.unlisted === 1 ? "is" : "are"} counted in the figures but not listed.
                </p>
              ) : null}
              <div className="flex flex-wrap items-center gap-3 text-meta text-muted-foreground">
                <span>
                  Showing {formatCount(shown.members.length)} of {formatCount(page.members_total)}. {PERSON_COUNTS_NOTE}
                </span>
                {page.next_cursor ? (
                  <Button
                    variant="outline"
                    className={pendingClass(busy === key) || undefined}
                    disabled={stale || busy !== null}
                    onClick={() => void more()}
                  >
                    Load more members
                  </Button>
                ) : null}
              </div>
            </Section>
          ) : null}
        </div>
      )}
    </section>
  );
}
