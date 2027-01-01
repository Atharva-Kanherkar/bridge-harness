import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Segmented } from "@/components/ui/segmented";
import { SelectField } from "@/components/ui/select";
import { pendingClass, SkeletonRegion, SkeletonRows } from "@/components/ui/skeleton";
import type { BoardMetric, RepoFigures, RepositoryPage, SessionListRow } from "../api";
import type { ScreenProps } from "../Console";
import { runsUsage } from "../roles";
import { failureRate, personHref } from "../rollups";
import { sessionHref, startedLabel } from "../sessions";
import { OutsideMark } from "../ledgers";
import { TableFrame } from "../TableFrame";
import { AppLink, Figure, Figures, Heading, Notice, Section } from "../ui";
import { formatCost, formatCount, formatTokens, harnessName, RANGES, type Range, rangeOf } from "../usage";
import { formatMetric, metricValue, TRACK, TrendChart } from "./OverviewScreen";

/**
 * One repository's page (#1433): its figures, daily trend, harnesses, the
 * people in the caller's scope who work in it, and its latest sessions.
 */

const METRICS: { value: BoardMetric; label: string }[] = [
  { value: "sessions", label: "Sessions" },
  { value: "tokens", label: "Tokens" },
  { value: "api_equivalent", label: "API-equivalent" },
  { value: "billed", label: "Billed spend" },
];

const PAGE = 50;
const SESSIONS = 20;
const CELL = "px-3 py-2 text-right tabular-nums whitespace-nowrap";
const HEAD = "px-3 py-1.5 text-right font-normal whitespace-nowrap";
const FIGURES = ["Sessions", "Turns", "Tokens", "Billed spend", "API-equivalent"];

const money = (value: number | null) => (value === null ? "None" : formatCost(value));

type Figures = Omit<RepoFigures, "repo">;

function FigureCells({ row }: { row: Figures }) {
  return (
    <>
      <td className={CELL}>{formatCount(row.sessions)}</td>
      <td className={CELL}>{formatCount(row.turns)}</td>
      <td className={CELL}>{formatTokens(row.tokens)}</td>
      <td className={CELL}>{money(row.billed_microusd)}</td>
      <td className={CELL}>{money(row.api_equivalent_microusd)}</td>
    </>
  );
}

function FigureTable({ label, first, rows }: { label: string; first: string; rows: { key: string; cell: ReactNode; figures: Figures }[] }) {
  return (
    <TableFrame label={label} bare>
      <table aria-label={label} className="w-full text-left text-ui">
        <thead className="text-meta text-muted-foreground">
          <tr>
            <th scope="col" className="px-3 py-1.5 font-normal">
              {first}
            </th>
            {FIGURES.map((title) => (
              <th key={title} scope="col" className={HEAD}>
                {title}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-border">
          {rows.map((row) => (
            <tr key={row.key}>
              <td className="px-3 py-2">{row.cell}</td>
              <FigureCells row={row.figures} />
            </tr>
          ))}
        </tbody>
      </table>
    </TableFrame>
  );
}

function Kpis({ page }: { page: RepositoryPage }) {
  const row = page.figures;
  return (
    <Figures label="Key figures">
      <Figure label="People" value={formatCount(row.people)} />
      <Figure label="Sessions" value={formatCount(row.sessions)} />
      <Figure label="Tokens" value={formatTokens(row.tokens)} />
      <Figure label="Billed spend" value={money(row.billed_microusd)} note="API keys" />
      <Figure label="API-equivalent value" value={money(row.api_equivalent_microusd)} note="Subscriptions at list price, not billed" />
      {page.level >= 2 ? <Figure label="Tool failures" value={failureRate(row)} /> : null}
      {page.level >= 2 ? <Figure label="Linked pull requests" value={formatCount(row.prs ?? 0)} /> : null}
      {row.unpriced_turns > 0 ? <Figure label="Unpriced turns" value={formatCount(row.unpriced_turns)} /> : null}
    </Figures>
  );
}

function Sessions({ orgId, rows }: { orgId: string; rows: SessionListRow[] }) {
  return (
    <TableFrame label="Latest sessions" bare>
      <table aria-label="Latest sessions" className="w-full text-left text-ui">
        <thead className="text-meta text-muted-foreground">
          <tr>
            <th scope="col" className="px-3 py-1.5 font-normal">
              Session
            </th>
            <th scope="col" className="px-3 py-1.5 font-normal">
              Person
            </th>
            {["Turns", "Tokens", "Estimated cost"].map((title) => (
              <th key={title} scope="col" className={HEAD}>
                {title}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-border">
          {rows.map((row) => (
            <tr key={`${row.person_id}:${row.session_id}`} data-session={row.session_id}>
              <td className="px-3 py-2 whitespace-nowrap">
                <AppLink href={sessionHref(orgId, row.session_id, row.person_id)} className="font-medium tabular-nums">
                  {startedLabel(row.started_at)}
                </AppLink>
                <span className="block text-meta text-muted-foreground">
                  {harnessName(row.harness)}
                  <OutsideMark outside={row.outside} />
                </span>
              </td>
              <td className="px-3 py-2">{row.name || row.email || row.person_id}</td>
              <td className={CELL}>{formatCount(row.turns)}</td>
              <td className={CELL}>{formatTokens(row.tokens_total)}</td>
              <td className={CELL}>{formatCost(row.estimated_microusd)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </TableFrame>
  );
}

export function RepositoryScreen({ api, org, repo }: ScreenProps & { repo: string }) {
  const [days, setDays] = useState<Range>(30);
  const [metric, setMetric] = useState<BoardMetric>("tokens");
  const [state, setState] = useState<{ key: string; page: RepositoryPage; people: RepositoryPage["people"] } | null>(null);
  const [sessions, setSessions] = useState<{ key: string; rows: SessionListRow[] } | null>(null);
  const [error, setError] = useState<{ key: string; value: unknown } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const seq = useRef(0);
  const range = useMemo(() => rangeOf(days, Date.now()), [days]);
  const key = JSON.stringify({ org: org.id, repo, ...range });

  useEffect(() => {
    seq.current += 1;
    let live = true;
    api.telemetryRepositoryPage(org.id, repo, { ...range, limit: PAGE }).then(
      (page) => {
        if (!live) return;
        setState({ key, page, people: page.people });
        setError(null);
        // The sessions read is the explorer's, so a failure there leaves the figures standing.
        api.telemetrySessionList(org.id, { ...range, repo: page.repo, limit: SESSIONS }).then(
          (list) => live && setSessions({ key, rows: list.sessions }),
          () => live && setSessions({ key, rows: [] }),
        );
      },
      (failure: unknown) => live && setError({ key, value: failure }),
    );
    return () => {
      live = false;
    };
  }, [api, org.id, repo, range, key]);

  const shown = state;
  const stale = shown !== null && shown.key !== key;
  const activeError = error?.key === key ? error.value : null;
  const more = async () => {
    const cursor = shown?.page.next_cursor;
    if (!shown || stale || !cursor || busy !== null) return;
    const at = seq.current;
    setBusy(key);
    try {
      const page = await api.telemetryRepositoryPage(org.id, repo, { ...range, limit: PAGE, cursor });
      if (seq.current !== at) return;
      setState({ key: shown.key, page, people: [...shown.people, ...page.people] });
    } catch (failure) {
      if (seq.current === at) setError({ key, value: failure });
    } finally {
      if (seq.current === at) setBusy(null);
    }
  };

  // A member reads the repository's figures, and no one else's name or session.
  const runs = runsUsage(org);
  const page = shown?.page ?? null;
  const label = METRICS.find((item) => item.value === metric)?.label ?? metric;
  const latest = sessions?.key === key ? sessions.rows : null;
  const filters = (
    <SelectField
      label="Range"
      className="w-36"
      value={String(days)}
      options={RANGES.map((value) => ({ value: String(value), label: `Last ${value} days` }))}
      onChange={(value) => setDays(Number(value) as Range)}
    />
  );

  return (
    <section aria-labelledby="repository-title" className="flex flex-col gap-5">
      <div className="-mb-3 text-ui">
        <AppLink href={`/${org.id}/repositories`}>All repositories</AppLink>
      </div>
      <Heading id="repository-title" title={page?.repo ?? repo} description={`Agent work in this repository across ${org.name}.`} action={filters} />
      <Notice error={activeError} />
      {page === null || shown === null ? (
        activeError ? null : (
          <SkeletonRegion label="Reading the repository">
            <SkeletonRows rows={6} />
          </SkeletonRegion>
        )
      ) : (
        <div className="flex flex-col gap-5" aria-busy={stale}>
          {page.level === 0 ? <p className="text-ui text-muted-foreground">Agent telemetry is off, so nobody reports.</p> : null}
          {page.figures.sessions === 0 ? <p className="text-ui text-muted-foreground">No agent work in this repository in this range.</p> : null}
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
          <Section title="Harnesses">
            {page.harnesses.length === 0 ? (
              <p className="text-ui text-muted-foreground">None in this range.</p>
            ) : (
              <FigureTable
                label="Harnesses"
                first="Harness"
                rows={page.harnesses.map((row) => ({ key: row.harness ?? "", cell: harnessName(row.harness), figures: row }))}
              />
            )}
          </Section>
          {runs ? (
            <Section title="People">
              {shown.people.length === 0 ? (
                <p className="text-ui text-muted-foreground">Nobody in your scope worked here in this range.</p>
              ) : (
                <FigureTable
                  label="People"
                  first="Person"
                  rows={shown.people.map((row) => ({
                    key: row.person_id,
                    cell: (
                      <AppLink href={personHref(org.id, row.person_id)} className="font-medium">
                        {row.name || row.email || row.person_id}
                      </AppLink>
                    ),
                    figures: row,
                  }))}
                />
              )}
              <div className="flex flex-wrap items-center gap-3 text-meta text-muted-foreground">
                <span>
                  Showing {formatCount(shown.people.length)} of {formatCount(page.people_total)}.
                  {page.unlisted > 0 ? ` The figures also count ${formatCount(page.unlisted)} ${page.unlisted === 1 ? "person" : "people"} outside your teams.` : null}
                </span>
                {page.next_cursor ? (
                  <Button
                    variant="outline"
                    className={pendingClass(busy === key) || undefined}
                    disabled={stale || busy !== null}
                    onClick={() => void more()}
                  >
                    Load more people
                  </Button>
                ) : null}
              </div>
            </Section>
          ) : null}
          <Section title={runs ? "Latest sessions" : "Your latest sessions"}>
            {latest === null ? (
              <SkeletonRows rows={3} />
            ) : latest.length === 0 ? (
              <p className="text-ui text-muted-foreground">No sessions to show.</p>
            ) : (
              <Sessions orgId={org.id} rows={latest} />
            )}
          </Section>
        </div>
      )}
    </section>
  );
}
