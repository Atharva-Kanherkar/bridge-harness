import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { Segmented } from "@/components/ui/segmented";
import { SelectField } from "@/components/ui/select";
import { SkeletonRegion, SkeletonRows } from "@/components/ui/skeleton";
import { Tip } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import type { Board, BoardFigures, BoardMetric, HeatCell, HeatMetric, TokenField } from "../api";
import { AskInBridge } from "../AskInBridge";
import type { ScreenProps } from "../Console";
import { FindingsPanel } from "../FindingsPanel";
import { CostLedgerCards } from "../ledgers";
import { navigate } from "../router";
import { AppLink, Heading, Notice } from "../ui";
import {
  daysOf,
  fillOf,
  formatCost,
  formatTokens,
  harnessName,
  NOT_MEASURED,
  RANGES,
  type Range,
  rangeOf,
  swatchOf,
} from "../usage";

export { harnessName, RANGES, rangeOf };

/**
 * The first screen an admin sees (#1429): who is active, on which agents,
 * what it costs, where plan limits pinch, and who is not reporting. A member
 * whose organization shares team or org totals sees the figures with nobody
 * named.
 */

/**
 * The shared track's inactive labels are 4.48:1 on --muted in dark, under the
 * console's 4.5:1 bar, so the track sits on the page ground in dark.
 */
export const TRACK = "dark:bg-background";

const METRICS: { value: BoardMetric; label: string }[] = [
  { value: "sessions", label: "Sessions" },
  { value: "tokens", label: "Tokens" },
  { value: "api_equivalent", label: "API-equivalent" },
  { value: "billed", label: "Billed spend" },
];

const HEAT_METRICS: { value: HeatMetric; label: string }[] = [
  { value: "sessions", label: "Sessions" },
  { value: "active_minutes", label: "Active minutes" },
  { value: "tokens", label: "Tokens" },
];

const TOKEN_KINDS: { field: TokenField; label: string }[] = [
  { field: "uncached_input", label: "Uncached input" },
  { field: "cache_read", label: "Cache read" },
  { field: "cache_write", label: "Cache write" },
  { field: "output", label: "Output" },
  { field: "reasoning", label: "Reasoning" },
];

const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

export function metricValue(figures: BoardFigures, metric: BoardMetric): number {
  if (metric === "sessions") return figures.sessions;
  if (metric === "tokens") return figures.tokens ?? 0;
  if (metric === "billed") return figures.billed_microusd;
  return figures.api_equivalent_microusd ?? 0;
}

export function formatMetric(value: number, metric: BoardMetric | HeatMetric): string {
  if (metric === "billed" || metric === "api_equivalent") return formatCost(value);
  return value.toLocaleString("en-US");
}

const count = (value: number) => value.toLocaleString("en-US");

export function Card({ label, value, note, tip }: { label: string; value: string; note?: string; tip?: string }) {
  const body = (
    <div className="rounded-card border border-border px-4 py-3">
      <dt className="text-meta text-muted-foreground">{label}</dt>
      <dd className="mt-1 text-ui font-semibold tabular-nums">{value}</dd>
      {note ? <dd className="text-meta text-muted-foreground">{note}</dd> : null}
    </div>
  );
  return tip ? <Tip label={tip}>{body}</Tip> : body;
}

function Kpis({ board }: { board: Board }) {
  const { kpis, totals } = board;
  const breakdown = TOKEN_KINDS.map(({ field, label }) => `${label}: ${formatTokens(totals.tokens[field])}`).join("\n");
  return (
    <dl aria-label="Key figures" className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
      <Card label="Active people" value={count(kpis.active_people)} />
      <Card label="Sessions" value={count(kpis.sessions)} />
      <Card label="Tokens" value={formatTokens(kpis.tokens)} tip={breakdown} />
      <Card label="Billed spend" value={formatCost(kpis.billed_microusd)} note="API keys" />
      <Card
        label="API-equivalent value"
        value={formatCost(kpis.api_equivalent_microusd)}
        note="Subscriptions at list price, not billed"
      />
      {kpis.unpriced_turns > 0 ? <Card label="Unpriced turns" value={count(kpis.unpriced_turns)} /> : null}
    </dl>
  );
}


/**
 * Bars by UTC day, stacked by harness, for any figure: the Overview's trend
 * and the person page's (#1430). An accessible table carries the totals.
 */
export function TrendChart({
  from,
  to,
  rows,
  label,
  format,
}: {
  from: string;
  to: string;
  rows: { day: string; harness: string | null; value: number }[];
  label: string;
  format: (value: number) => string;
}) {
  const days = daysOf(from, to);
  const harnesses = [...new Set(rows.map((row) => row.harness))].sort((a, b) => (a ?? "").localeCompare(b ?? ""));
  const byDay = new Map<string, Map<string | null, number>>();
  for (const row of rows) {
    const day = byDay.get(row.day) ?? new Map<string | null, number>();
    day.set(row.harness, (day.get(row.harness) ?? 0) + row.value);
    byDay.set(row.day, day);
  }
  const totals = days.map((day) => [...(byDay.get(day)?.values() ?? [])].reduce((sum, value) => sum + value, 0));
  const max = Math.max(0, ...totals);
  const width = 720;
  const height = 160;
  const slot = width / days.length;
  const bar = Math.max(1, slot * 0.7);
  return (
    <figure className="flex flex-col gap-2">
      <svg
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        aria-label={`${label} by day, stacked by harness. Highest day ${format(max)}.`}
        className="h-40 w-full"
        preserveAspectRatio="none"
      >
        {days.map((day, index) => {
          let base = height;
          return harnesses.map((harness) => {
            const value = byDay.get(day)?.get(harness) ?? 0;
            if (value <= 0 || max === 0) return null;
            const h = (value / max) * (height - 4);
            base -= h;
            return (
              <rect
                key={`${day}:${harness ?? ""}`}
                x={index * slot + (slot - bar) / 2}
                y={base}
                width={bar}
                height={h}
                className={fillOf(harness)}
                data-day={day}
                data-harness={harness ?? ""}
              >
                <title>{`${day} ${harnessName(harness)}: ${format(value)}`}</title>
              </rect>
            );
          });
        })}
      </svg>
      <figcaption className="flex flex-wrap items-center justify-between gap-3 text-meta text-muted-foreground">
        <span className="tabular-nums">
          {from} to {to}
        </span>
        <ul aria-label="Harnesses" className="flex flex-wrap gap-3">
          {harnesses.map((harness) => (
            <li key={harness ?? ""} className="flex items-center gap-1.5">
              <span aria-hidden="true" className={cn("size-2 rounded-full", swatchOf(harness))} />
              {harnessName(harness)}
            </li>
          ))}
        </ul>
      </figcaption>
      <table className="sr-only">
        <caption>{label} by day</caption>
        <tbody>
          {days.map((day, index) => (
            <tr key={day}>
              <th scope="row">{day}</th>
              <td>{format(totals[index] ?? 0)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </figure>
  );
}

function Trend({ board, metric }: { board: Board; metric: BoardMetric }) {
  const label = METRICS.find((item) => item.value === metric)?.label ?? metric;
  return (
    <TrendChart
      from={board.from}
      to={board.to}
      rows={board.trend.map((row) => ({ day: row.day, harness: row.harness, value: metricValue(row, metric) }))}
      label={label}
      format={(value) => formatMetric(value, metric)}
    />
  );
}

const heatValue = (cell: HeatCell, metric: HeatMetric) =>
  metric === "sessions" ? cell.sessions : metric === "active_minutes" ? cell.active_minutes : (cell.tokens ?? 0);

function Heatmap({ board, metric, nameOf }: { board: Board; metric: HeatMetric; nameOf: (id: string) => string }) {
  const cells = new Map(board.heatmap.cells.map((cell) => [cell.weekday * 24 + cell.hour, cell]));
  const max = Math.max(0, ...board.heatmap.cells.map((cell) => heatValue(cell, metric)));
  const size = 22;
  const left = 36;
  const top = 16;
  const label = HEAT_METRICS.find((item) => item.value === metric)?.label ?? metric;
  return (
    <svg
      viewBox={`0 0 ${left + 24 * size} ${top + 7 * size}`}
      role="img"
      aria-label={`${label} by weekday and hour, ${board.heatmap.tz}.`}
      className="w-full max-w-3xl"
    >
      {[0, 3, 6, 9, 12, 15, 18, 21].map((hour) => (
        <text key={hour} x={left + hour * size + size / 2} y={11} textAnchor="middle" className="fill-muted-foreground text-micro">
          {String(hour).padStart(2, "0")}
        </text>
      ))}
      {WEEKDAYS.map((day, weekday) => (
        <g key={day}>
          <text x={0} y={top + weekday * size + size * 0.65} className="fill-muted-foreground text-micro">
            {day}
          </text>
          {Array.from({ length: 24 }, (_, hour) => {
            const cell = cells.get(weekday * 24 + hour);
            const value = cell ? heatValue(cell, metric) : 0;
            const people = cell?.top?.[metric] ?? [];
            const who = people.length > 0 ? `. ${people.map((row) => nameOf(row.person_id)).join(", ")}` : "";
            return (
              <rect
                key={hour}
                x={left + hour * size + 1}
                y={top + weekday * size + 1}
                width={size - 2}
                height={size - 2}
                rx={3}
                className={value > 0 ? "fill-foreground" : "fill-muted"}
                fillOpacity={value > 0 && max > 0 ? Math.max(0.08, value / max) : 1}
                data-cell={`${weekday}:${hour}`}
              >
                <title>{`${day} ${String(hour).padStart(2, "0")}:00: ${formatMetric(value, metric)}${who}`}</title>
              </rect>
            );
          })}
        </g>
      ))}
    </svg>
  );
}

function Section({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) {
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

/** A person's name, linked to their person page when the caller may open it (#1430). */
type PersonLabel = (id: string) => ReactNode;

function Pressure({ board, nameOf }: { board: Board; nameOf: PersonLabel }) {
  const pressure = board.pressure;
  if (!pressure) return null;
  return (
    <Section title="Plan pressure">
      {pressure.people.length === 0 ? (
        <p className="text-ui text-muted-foreground">No one reached 90% of a 7-day plan window or ran out of a 5-hour one.</p>
      ) : (
        <table className="w-full text-left text-ui">
          <thead className="text-meta text-muted-foreground">
            <tr>
              <th className="py-1 font-normal">Person</th>
              <th className="py-1 font-normal">Harness</th>
              <th className="py-1 text-right font-normal">7-day peak</th>
              <th className="py-1 text-right font-normal">5-hour limit hits</th>
            </tr>
          </thead>
          <tbody>
            {pressure.people.map((row) => (
              <tr key={`${row.person_id}:${row.harness ?? ""}`} className="border-t border-border">
                <td className="py-1.5">{nameOf(row.person_id)}</td>
                <td className="py-1.5">{harnessName(row.harness)}</td>
                <td className="py-1.5 text-right tabular-nums">{row.peak_7d === null ? NOT_MEASURED : `${Math.round(row.peak_7d)}%`}</td>
                <td className="py-1.5 text-right tabular-nums">{count(row.five_hour_hits)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <p className="text-meta text-muted-foreground">
        {pressure.not_measured.length > 0
          ? `Plan limits not measured for ${pressure.not_measured.map(harnessName).join(", ")}. `
          : ""}
        Rate limit errors: not measured.
      </p>
    </Section>
  );
}

function Coverage({ board, nameOf }: { board: Board; nameOf: PersonLabel }) {
  const coverage = board.coverage;
  if (!coverage) return null;
  const quiet = coverage.people.filter((row) => !row.reporting);
  return (
    <Section title="Coverage">
      <dl aria-label="Coverage figures" className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Card label="Managed people" value={count(coverage.managed)} />
        <Card label="Signed in to Bridge" value={count(coverage.signed_in)} />
        <Card label="Reporting, last 14 days" value={count(coverage.reporting)} />
        <Card label="Never reported" value={count(coverage.never_reported)} />
        {coverage.unmatched_events ? <Card label="Unmatched ingest events" value={count(coverage.unmatched_events)} /> : null}
      </dl>
      {quiet.length > 0 ? (
        <ul aria-label="Not reporting" className="flex flex-col gap-1 text-ui">
          {quiet.slice(0, 20).map((row) => (
            <li key={row.person_id} className="flex justify-between gap-3">
              <span>{nameOf(row.person_id)}</span>
              <span className="text-meta text-muted-foreground">
                {!row.signed_in ? "Not signed in" : row.ever_reported ? "Quiet for 14 days" : "Never reported"}
              </span>
            </li>
          ))}
          {quiet.length > 20 ? <li className="text-meta text-muted-foreground">And {count(quiet.length - 20)} more</li> : null}
        </ul>
      ) : null}
    </Section>
  );
}

function TopList({ title, rows, metric }: { title: string; rows: { key: string; label: string; href?: string; value: number }[]; metric: BoardMetric }) {
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <h3 className="text-meta text-muted-foreground">{title}</h3>
      {rows.length === 0 ? (
        <p className="text-ui text-muted-foreground">None in this range.</p>
      ) : (
        <ol aria-label={title} className="flex flex-col gap-1 text-ui">
          {rows.map((row) => (
            <li key={row.key} className="flex justify-between gap-3">
              {row.href ? (
                <a
                  href={row.href}
                  className="truncate underline-offset-2 hover:underline"
                  onClick={(event) => {
                    if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
                    event.preventDefault();
                    navigate(row.href ?? "");
                  }}
                >
                  {row.label}
                </a>
              ) : (
                <span className="truncate">{row.label}</span>
              )}
              <span className="shrink-0 tabular-nums text-muted-foreground">{formatMetric(row.value, metric)}</span>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

function Tops({
  board,
  metric,
  nameOf,
  teamHref,
  personHref,
}: {
  board: Board;
  metric: BoardMetric;
  nameOf: (id: string) => string;
  teamHref: ((id: string) => string) | null;
  personHref: ((id: string) => string) | null;
}) {
  const top = board.top;
  if (!top) return null;
  const label = METRICS.find((item) => item.value === metric)?.label ?? metric;
  return (
    <Section title={`Top by ${label.toLowerCase()}`}>
      <div className="grid gap-6 sm:grid-cols-2 lg:grid-cols-4">
        <TopList
          title="People"
          metric={metric}
          rows={top.people[metric].map((row) => ({
            key: row.person_id,
            label: nameOf(row.person_id),
            href: personHref?.(row.person_id),
            value: row.value,
          }))}
        />
        <TopList
          title="Teams"
          metric={metric}
          rows={top.teams[metric].map((row) => ({
            key: row.team_id,
            label: board.names.teams[row.team_id] ?? row.team_id,
            href: teamHref?.(row.team_id),
            value: row.value,
          }))}
        />
        <TopList
          title="Repositories"
          metric={metric}
          rows={top.repositories[metric].map((row) => ({ key: row.repo ?? "", label: row.repo ?? "No repository", value: row.value }))}
        />
        <TopList
          title="Models"
          metric={metric}
          rows={top.models[metric].map((row) => ({ key: row.model ?? "", label: row.model ?? "Unknown model", value: row.value }))}
        />
      </div>
    </Section>
  );
}

const hasData = (board: Board) =>
  board.totals.sessions > 0 || board.totals.turns > 0 || board.totals.active_minutes > 0 || board.heatmap.cells.length > 0;

function Empty({ board, admin, orgId }: { board: Board; admin: boolean; orgId: string }) {
  if (board.level === 0) {
    return (
      <div className="rounded-card border border-border px-6 py-8">
        <h2 className="text-ui font-semibold">Agent telemetry is off</h2>
        <p className="mt-1 text-ui text-muted-foreground">
          Nothing leaves members' Macs. Choose a capture level and each managed person's Mac starts sending within minutes of
          reading it.
        </p>
        {admin ? (
          <a
            href={`/${orgId}/policy`}
            className="mt-3 inline-block text-ui underline underline-offset-2"
            onClick={(event) => {
              if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
              event.preventDefault();
              navigate(`/${orgId}/policy`);
            }}
          >
            Turn it on in Policy
          </a>
        ) : (
          <p className="mt-3 text-ui text-muted-foreground">An org owner or admin can turn it on.</p>
        )}
      </div>
    );
  }
  return (
    <div className="rounded-card border border-border px-6 py-8">
      <h2 className="text-ui font-semibold">Nothing recorded in this range yet</h2>
      <p className="mt-1 text-ui text-muted-foreground">
        Each managed person's Mac sends within a few minutes of their next agent session while Bridge is open. Someone the
        organization has just started managing is picked up within a day.
      </p>
    </div>
  );
}

export function OverviewScreen({ api, org }: ScreenProps) {
  const [days, setDays] = useState<Range>(30);
  const [team, setTeam] = useState("");
  const [harness, setHarness] = useState("");
  const [metric, setMetric] = useState<BoardMetric>("tokens");
  const [heatMetric, setHeatMetric] = useState<HeatMetric>("sessions");
  const [board, setBoard] = useState<Board | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [harnesses, setHarnesses] = useState<string[]>([]);
  const [teams, setTeams] = useState<{ id: string; name: string }[]>([]);
  const range = useMemo(() => rangeOf(days, Date.now()), [days]);
  const tz = useMemo(() => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC", []);
  const admin = org.role === "org_owner" || org.role === "org_admin";

  useEffect(() => {
    let live = true;
    api
      .telemetryBoard(org.id, { ...range, tz, team: team || undefined, harness: harness || undefined })
      .then(
        (answer) => {
          if (!live) return;
          setBoard(answer);
          setError(null);
          if (!harness) {
            setHarnesses(
              answer.by_harness
                .map((row) => row.harness)
                .filter((name): name is string => name !== null)
                .sort(),
            );
          }
        },
        (failure: unknown) => live && setError(failure),
      );
    return () => {
      live = false;
    };
  }, [api, org.id, range, team, harness, tz]);

  const selectedTeam = useRef(team);
  useEffect(() => {
    selectedTeam.current = team;
  }, [team]);

  const named = board?.top !== null && board !== null;
  useEffect(() => {
    if (!named) return;
    let live = true;
    Promise.all([api.telemetryTeams(org.id, range), admin ? Promise.resolve(null) : api.telemetryAccess(org.id)]).then(
      ([answer, access]) => {
        if (!live) return;
        const allowed = access === null ? null : new Set(typeof access.scope === "object" ? access.scope.teams : []);
        const next = answer.teams
          .filter((row): row is typeof row & { name: string } => row.name !== null && (allowed === null || allowed.has(row.team_id)))
          .map((row) => ({ id: row.team_id, name: row.name }));
        const current = selectedTeam.current;
        setTeams((prev) => {
          const withSelected =
            current && !next.some((item) => item.id === current)
              ? [...next, prev.find((item) => item.id === current) ?? { id: current, name: current }]
              : next;
          return withSelected.sort((a, b) => a.name.localeCompare(b.name));
        });
      },
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [api, org.id, named, range, admin]);

  const nameOf = (id: string) => {
    const person = board?.names.people[id];
    return person?.name || person?.email || "Someone";
  };
  // Names come only to callers who run the People list, so each opens the person's page.
  const personHref = named ? (id: string) => `/${org.id}/people/${encodeURIComponent(id)}` : null;
  const personLink: PersonLabel = (id) =>
    personHref ? (
      <AppLink href={personHref(id)} className="truncate">
        {nameOf(id)}
      </AppLink>
    ) : (
      nameOf(id)
    );

  const filters = (
    <div className="flex flex-wrap items-end gap-2">
      <SelectField
        label="Range"
        size="sm"
        className="w-36"
        value={String(days)}
        options={RANGES.map((value) => ({ value: String(value), label: `Last ${value} days` }))}
        onChange={(value) => setDays(Number(value) as Range)}
      />
      {named && teams.length > 0 ? (
        <SelectField
          label="Team"
          size="sm"
          className="w-44"
          value={team}
          options={[{ value: "", label: "All teams" }, ...teams.map((item) => ({ value: item.id, label: item.name }))]}
          onChange={setTeam}
        />
      ) : null}
      <SelectField
        label="Harness"
        size="sm"
        className="w-40"
        value={harness}
        options={[{ value: "", label: "All harnesses" }, ...harnesses.map((name) => ({ value: name, label: harnessName(name) }))]}
        onChange={setHarness}
      />
      <AskInBridge org={org} />
    </div>
  );

  return (
    <section aria-labelledby="overview-title" className="flex flex-col gap-5">
      <Heading
        id="overview-title"
        title="Overview"
        description="Who is active, on which agents, what it costs, where plan limits pinch, and who is not reporting."
        action={filters}
      />
      {/* What needs attention comes before any figure, and does not wait for them. */}
      {admin || org.teamAdmin ? <FindingsPanel api={api} org={org} /> : null}
      <Notice error={error} />
      {board === null ? (
        error ? null : (
          <SkeletonRegion label="Overview">
            <SkeletonRows rows={6} />
          </SkeletonRegion>
        )
      ) : (
        <>
          {hasData(board) ? (
            <>
              <Kpis board={board} />
              <CostLedgerCards ledgers={board.kpis.ledgers} />
              <Section
                title="Daily trend"
                action={<Segmented<BoardMetric> label="Trend metric" className={TRACK} value={metric} options={METRICS} onChange={setMetric} />}
              >
                <Trend board={board} metric={metric} />
              </Section>
              <Section
                title="When people work"
                action={
                  <Segmented<HeatMetric> label="Heatmap metric" className={TRACK} value={heatMetric} options={HEAT_METRICS} onChange={setHeatMetric} />
                }
              >
                <Heatmap board={board} metric={heatMetric} nameOf={nameOf} />
                <p className="text-meta text-muted-foreground">Times in {board.heatmap.tz}.</p>
              </Section>
              <Pressure board={board} nameOf={personLink} />
              <Tops
                board={board}
                metric={metric}
                nameOf={nameOf}
                teamHref={named ? (id) => `/${org.id}/teams-usage/${encodeURIComponent(id)}` : null}
                personHref={personHref}
              />
            </>
          ) : (
            <Empty board={board} admin={admin} orgId={org.id} />
          )}
          <Coverage board={board} nameOf={personLink} />
        </>
      )}
    </section>
  );
}
