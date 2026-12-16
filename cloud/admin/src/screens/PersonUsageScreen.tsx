import { type ReactNode, useEffect, useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { Segmented } from "@/components/ui/segmented";
import { SelectField } from "@/components/ui/select";
import { pendingClass, SkeletonRegion, SkeletonRows } from "@/components/ui/skeleton";
import type { HarnessPressure, PersonFigures, PersonUsage, PlanReading, SessionRow, ToolUsage } from "../api";
import type { ScreenProps } from "../Console";
import { sessionHref } from "../sessions";
import { levelName } from "../telemetry";
import { FindingsPanel } from "../FindingsPanel";
import { CostLedgerCards, OutsideMark } from "../ledgers";
import { AppLink, Heading, Notice } from "../ui";
import {
  compareNullable,
  formatAccount,
  formatCost,
  formatCount,
  formatDuration,
  formatPercent,
  formatTokens,
  harnessName,
  NOT_MEASURED,
  RANGES,
  type Range,
  rangeOf,
} from "../usage";
import { DeleteAgentData } from "./DeleteAgentData";
import { TRACK, TrendChart } from "./OverviewScreen";

/**
 * One person's agent work in an organization (#1430): key figures, a daily
 * trend, models, tools, plan pressure per harness and sessions. The People
 * list opens it for someone in the caller's scope, and My usage renders the
 * same view for the signed-in person. It names nobody but the person it is
 * about and links to no one else.
 */

type PersonMetric = "sessions" | "turns" | "tokens" | "api_equivalent" | "billed" | "active_minutes";

const METRICS: { value: PersonMetric; label: string }[] = [
  { value: "sessions", label: "Sessions" },
  { value: "turns", label: "Turns" },
  { value: "tokens", label: "Tokens" },
  { value: "api_equivalent", label: "API-equivalent" },
  { value: "billed", label: "Billed spend" },
  { value: "active_minutes", label: "Active minutes" },
];

function figure(row: PersonFigures, metric: PersonMetric): number {
  if (metric === "sessions") return row.sessions;
  if (metric === "turns") return row.turns;
  if (metric === "tokens") return row.tokens ?? 0;
  if (metric === "billed") return row.billed_microusd ?? 0;
  if (metric === "api_equivalent") return row.api_equivalent_microusd ?? 0;
  return row.active_minutes;
}

const formatFigure = (value: number, metric: PersonMetric) =>
  metric === "billed" || metric === "api_equivalent" ? formatCost(value) : formatCount(value);

/** Adds what was sent; null only when nothing in the list was. */
const addKnown = (left: number | null, right: number | null) => (right === null ? left : (left ?? 0) + right);

function byHarness(trend: PersonUsage["trend"]) {
  const out = new Map<string, PersonFigures & { harness: string | null }>();
  for (const row of trend) {
    const key = row.harness ?? "";
    const held = out.get(key) ?? {
      harness: row.harness,
      sessions: 0,
      turns: 0,
      tokens: null,
      billed_microusd: null,
      api_equivalent_microusd: null,
      active_minutes: 0,
    };
    held.sessions += row.sessions;
    held.turns += row.turns;
    held.tokens = addKnown(held.tokens, row.tokens);
    held.billed_microusd = addKnown(held.billed_microusd, row.billed_microusd);
    held.api_equivalent_microusd = addKnown(held.api_equivalent_microusd, row.api_equivalent_microusd);
    held.active_minutes += row.active_minutes;
    out.set(key, held);
  }
  return [...out.values()].sort((a, b) => compareNullable(a.harness, b.harness));
}

function Card({ label, value, note }: { label: string; value: string; note?: string }) {
  return (
    <div className="rounded-card border border-border px-4 py-3">
      <dt className="text-meta text-muted-foreground">{label}</dt>
      <dd className="mt-1 text-ui font-semibold tabular-nums">{value}</dd>
      {note ? <dd className="text-meta text-muted-foreground">{note}</dd> : null}
    </div>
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

function Table({ label, head, children }: { label: string; head: string[]; children: ReactNode }) {
  return (
    <div className="overflow-x-auto">
      <table aria-label={label} className="w-full text-left text-ui">
        <thead className="text-meta text-muted-foreground">
          <tr>
            {head.map((heading, index) => (
              <th key={heading} scope="col" className={index === 0 ? "py-1 pr-3 font-normal" : "py-1 pl-3 text-right font-normal"}>
                {heading}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  );
}

const CELL = "py-1.5 pl-3 text-right tabular-nums";
const FIRST = "py-1.5 pr-3";

function Kpis({ usage }: { usage: PersonUsage }) {
  const { kpis } = usage;
  return (
    <dl aria-label="Key figures" className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
      <Card label="Sessions" value={formatCount(kpis.sessions)} note="That called a model" />
      <Card label="Turns" value={formatCount(kpis.turns)} />
      <Card label="Tokens" value={formatTokens(kpis.tokens)} />
      <Card label="Billed spend" value={formatCost(kpis.billed_microusd)} note="API keys" />
      <Card label="API-equivalent value" value={formatCost(kpis.api_equivalent_microusd)} note="Subscriptions at list price, not billed" />
      <Card label="Active minutes" value={formatCount(kpis.active_minutes)} />
      <Card label="Active days" value={formatCount(kpis.active_days)} note="Days with a turn" />
      {kpis.unpriced_turns > 0 ? <Card label="Unpriced turns" value={formatCount(kpis.unpriced_turns)} /> : null}
    </dl>
  );
}

function HarnessTable({ usage }: { usage: PersonUsage }) {
  const rows = byHarness(usage.trend);
  if (rows.length === 0) return null;
  return (
    <Section title="By harness">
      <Table label="By harness" head={["Harness", "Sessions", "Turns", "Tokens", "Billed", "API-equivalent, not billed", "Active minutes"]}>
        {rows.map((row) => (
          <tr key={row.harness ?? ""} className="border-t border-border">
            <td className={FIRST}>{harnessName(row.harness)}</td>
            <td className={CELL}>{formatCount(row.sessions)}</td>
            <td className={CELL}>{formatCount(row.turns)}</td>
            <td className={CELL}>{formatTokens(row.tokens)}</td>
            <td className={CELL}>{row.billed_microusd === null ? "None" : formatCost(row.billed_microusd)}</td>
            <td className={CELL}>{row.api_equivalent_microusd === null ? "None" : formatCost(row.api_equivalent_microusd)}</td>
            <td className={CELL}>{formatCount(row.active_minutes)}</td>
          </tr>
        ))}
      </Table>
    </Section>
  );
}

function Models({ usage }: { usage: PersonUsage }) {
  if (usage.models.length === 0) return null;
  return (
    <Section title="Models">
      <Table label="Models" head={["Model", "Harness", "Turns", "Tokens", "Billed", "API-equivalent, not billed"]}>
        {usage.models.map((row) => (
          <tr key={`${row.model ?? ""}\u0000${row.harness ?? ""}`} className="border-t border-border">
            <td className={FIRST}>{row.model ?? "Unknown model"}</td>
            <td className="py-1.5 pl-3 text-right">{harnessName(row.harness)}</td>
            <td className={CELL}>{formatCount(row.turns)}</td>
            <td className={CELL}>{formatTokens(row.tokens)}</td>
            <td className={CELL}>{row.billed_microusd === null ? "None" : formatCost(row.billed_microusd)}</td>
            <td className={CELL}>{row.api_equivalent_microusd === null ? "None" : formatCost(row.api_equivalent_microusd)}</td>
          </tr>
        ))}
      </Table>
    </Section>
  );
}

const TOOL_GROUPS: { kind: string | null; label: string }[] = [
  { kind: "builtin", label: "Built-in" },
  { kind: "mcp", label: "MCP" },
  { kind: "skill", label: "Skills" },
  { kind: "subagent", label: "Subagents" },
];

/** Built-in, then MCP by server, skills, subagents, and anything else. */
export function toolGroups(tools: ToolUsage[]): { label: string; rows: ToolUsage[] }[] {
  const known = new Set(TOOL_GROUPS.map((group) => group.kind));
  const groups: { label: string; rows: ToolUsage[] }[] = [];
  for (const group of TOOL_GROUPS) {
    const rows = tools.filter((tool) => tool.kind === group.kind);
    if (group.kind !== "mcp") {
      if (rows.length > 0) groups.push({ label: group.label, rows });
      continue;
    }
    const servers = [...new Set(rows.map((tool) => tool.server))].sort(compareNullable);
    for (const server of servers) {
      groups.push({ label: `MCP · ${server ?? "Unknown server"}`, rows: rows.filter((tool) => tool.server === server) });
    }
  }
  const other = tools.filter((tool) => !known.has(tool.kind));
  if (other.length > 0) groups.push({ label: "Other", rows: other });
  return groups;
}

const successRate = (tool: ToolUsage) =>
  tool.outcomes === 0 ? NOT_MEASURED : formatPercent(((tool.outcomes - tool.failures) / tool.outcomes) * 100);

function Tools({ usage, orgName }: { usage: PersonUsage; orgName: string }) {
  const groups = toolGroups(usage.tools);
  return (
    <Section title="Tools">
      {groups.length === 0 ? (
        <p className="text-ui text-muted-foreground">
          {usage.level < 2
            ? `Tool activity is recorded from the Activity level. ${orgName} records ${levelName(usage.level)}.`
            : "No tool calls in this range."}
        </p>
      ) : (
        <div className="overflow-x-auto">
          <table aria-label="Tools" className="w-full text-left text-ui">
            <thead className="text-meta text-muted-foreground">
              <tr>
                <th scope="col" className="py-1 pr-3 font-normal">
                  Tool
                </th>
                <th scope="col" className="py-1 pl-3 text-right font-normal">
                  Calls
                </th>
                <th scope="col" className="py-1 pl-3 text-right font-normal">
                  Success rate
                </th>
                <th scope="col" className="py-1 pl-3 text-right font-normal">
                  Mean duration
                </th>
              </tr>
            </thead>
            {groups.map((group) => (
              <tbody key={group.label} aria-label={group.label}>
                <tr className="border-t border-border">
                  <th scope="rowgroup" colSpan={4} className="pt-3 pb-1 text-left text-meta font-medium text-muted-foreground">
                    {group.label}
                  </th>
                </tr>
                {group.rows.map((tool) => (
                  <tr key={`${tool.kind ?? ""}\u0000${tool.server ?? ""}\u0000${tool.name ?? ""}`} className="border-t border-border">
                    <td className={FIRST}>{tool.name ?? (tool.kind === "subagent" ? "Unnamed subagent" : "Unnamed")}</td>
                    <td className={CELL}>{formatCount(tool.calls)}</td>
                    <td className={CELL}>{successRate(tool)}</td>
                    <td className={CELL}>{formatDuration(tool.mean_duration_ms)}</td>
                  </tr>
                ))}
              </tbody>
            ))}
          </table>
        </div>
      )}
    </Section>
  );
}

function PeakBars({ entry, from, to }: { entry: HarnessPressure; from: string; to: string }) {
  const points = entry.daily.filter((row) => row.peak_7d !== null);
  if (points.length === 0) return null;
  const start = Date.parse(`${from}T00:00:00.000Z`);
  const span = Math.max(1, Math.round((Date.parse(`${to}T00:00:00.000Z`) - start) / 86_400_000) + 1);
  const width = 360;
  const height = 48;
  const slot = width / span;
  return (
    <svg
      viewBox={`0 0 ${width} ${height}`}
      role="img"
      aria-label={`${harnessName(entry.harness)} 7-day window, highest reading each day`}
      className="h-12 w-full max-w-md"
      preserveAspectRatio="none"
    >
      <line x1={0} x2={width} y1={height * 0.1} y2={height * 0.1} className="stroke-border" strokeDasharray="3 3" />
      {points.map((row) => {
        const index = Math.round((Date.parse(`${row.day}T00:00:00.000Z`) - start) / 86_400_000);
        if (index < 0 || index >= span) return null;
        const value = Math.max(0, Math.min(100, row.peak_7d ?? 0));
        const h = Math.max(1, (value / 100) * height);
        return (
          <rect
            key={row.day}
            x={index * slot + slot * 0.15}
            y={height - h}
            width={Math.max(1, slot * 0.7)}
            height={h}
            className={value >= 90 ? "fill-foreground" : "fill-muted-foreground"}
          >
            <title>{`${row.day}: ${formatPercent(row.peak_7d)}`}</title>
          </rect>
        );
      })}
    </svg>
  );
}

function readingLine(reading: PlanReading): string {
  const used = reading.used_percent === null ? NOT_MEASURED : `${Math.round(reading.used_percent)}% used`;
  const resets = reading.resets_at ? `, resets ${reading.resets_at.slice(0, 16).replace("T", " ")} UTC` : "";
  return `${formatAccount(reading)}, ${reading.window}: ${used}${resets}`;
}

function Pressure({ usage }: { usage: PersonUsage }) {
  if (usage.pressure.length === 0 && usage.quota.length === 0) return null;
  const byKey = new Map<string | null, HarnessPressure>(usage.pressure.map((entry) => [entry.harness, entry]));
  for (const reading of usage.quota) {
    if (!byKey.has(reading.harness)) {
      byKey.set(reading.harness, { harness: reading.harness, measured: false, daily: [], weekly: [], five_hour_hits: null, hit_days: [] });
    }
  }
  const harnesses = [...byKey.values()].sort((a, b) => compareNullable(a.harness, b.harness));
  return (
    <Section title="Plan pressure">
      <div className="grid gap-4 lg:grid-cols-2">
        {harnesses.map((entry) => {
          const weekPeak = entry.weekly.reduce<number | null>((max, row) => (row.peak_7d === null ? max : Math.max(max ?? 0, row.peak_7d)), null);
          const latest = usage.quota.filter((reading) => reading.harness === entry.harness);
          return (
            <div
              key={entry.harness ?? ""}
              aria-label={`${harnessName(entry.harness)} plan pressure`}
              role="group"
              className="flex flex-col gap-2 rounded-card border border-border p-3"
            >
              <h3 className="text-ui font-medium">{harnessName(entry.harness)}</h3>
              {!entry.measured ? (
                <p className="text-ui text-muted-foreground">
                  {NOT_MEASURED}. {harnessName(entry.harness)} sent no plan readings in this range.
                </p>
              ) : (
                <>
                  <dl className="grid grid-cols-2 gap-2">
                    <Card label="7-day peak" value={formatPercent(weekPeak)} />
                    <Card label="5-hour limit hits" value={entry.five_hour_hits === null ? NOT_MEASURED : formatCount(entry.five_hour_hits)} />
                  </dl>
                  <PeakBars entry={entry} from={usage.from} to={usage.to} />
                  {entry.weekly.length > 0 ? (
                    <ul aria-label={`${harnessName(entry.harness)} weekly peaks`} className="flex flex-wrap gap-x-4 gap-y-1 text-meta text-muted-foreground">
                      {entry.weekly.map((row) => (
                        <li key={row.week} className="tabular-nums">
                          Week of {row.week}: {formatPercent(row.peak_7d)}
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </>
              )}
              {latest.length > 0 ? (
                <ul aria-label={`${harnessName(entry.harness)} latest readings`} className="flex flex-col gap-1 text-meta text-muted-foreground">
                  {latest.map((reading) => (
                    <li key={`${reading.account_id ?? ""}\u0000${reading.window}`}>Latest: {readingLine(reading)}</li>
                  ))}
                </ul>
              ) : null}
            </div>
          );
        })}
      </div>
      <p className="text-meta text-muted-foreground">Rate limit errors: not measured.</p>
    </Section>
  );
}

function Accounts({ usage }: { usage: PersonUsage }) {
  const rows = usage.by_account ?? [];
  if (!rows.some((row) => row.account_id !== null || row.account_label !== null || row.account_email !== null)) return null;
  return (
    <Section title="By account">
      <Table label="By account" head={["Account", "Sessions", "Turns", "Tokens", "Estimated cost", "Reported cost"]}>
        {rows.map((row) => {
          const tokens = Object.values(row.tokens).filter((value): value is number => value !== null);
          return (
            <tr key={`${row.harness ?? ""}\u0000${row.account_id ?? ""}\u0000${row.account_email ?? ""}`} className="border-t border-border">
              <td className={FIRST}>{formatAccount(row, true)}</td>
              <td className={CELL}>{formatCount(row.sessions)}</td>
              <td className={CELL}>{formatCount(row.turns)}</td>
              <td className={CELL}>{formatTokens(tokens.length === 0 ? null : tokens.reduce((sum, value) => sum + value, 0))}</td>
              <td className={CELL}>{formatCost(row.cost.estimated_microusd)}</td>
              <td className={CELL}>{formatCost(row.cost.reported_microusd)}</td>
            </tr>
          );
        })}
      </Table>
    </Section>
  );
}

function Sessions({ api, orgId, personId, range }: { api: ScreenProps["api"]; orgId: string; personId: string; range: { from: string; to: string } }) {
  const key = `${orgId}:${personId}:${range.from}:${range.to}`;
  const [state, setState] = useState<{ key: string; rows: SessionRow[]; next: string | null; error: unknown } | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    api.telemetrySessions(orgId, { ...range, person_id: personId }).then(
      (answer) => live && setState({ key, rows: answer.sessions, next: answer.next_cursor, error: null }),
      (failure: unknown) => live && setState({ key, rows: [], next: null, error: failure }),
    );
    return () => {
      live = false;
    };
  }, [api, orgId, personId, range, key]);

  const current = state?.key === key ? state : null;
  const busy = busyKey === key;
  const more = async () => {
    const cursor = current?.next;
    if (!cursor || busy) return;
    setBusyKey(key);
    try {
      const answer = await api.telemetrySessions(orgId, { ...range, person_id: personId, cursor });
      setState((prev) =>
        prev?.key === key && prev.next === cursor
          ? { key, rows: [...prev.rows, ...answer.sessions], next: answer.next_cursor, error: null }
          : prev,
      );
    } catch (failure) {
      setState((prev) => (prev?.key === key ? { ...prev, error: failure } : prev));
    } finally {
      setBusyKey((prev) => (prev === key ? null : prev));
    }
  };

  return (
    <Section title="Sessions">
      {current === null ? (
        <SkeletonRegion label="Reading sessions">
          <SkeletonRows rows={3} />
        </SkeletonRegion>
      ) : current.rows.length === 0 ? (
        current.error ? null : <p className="text-ui text-muted-foreground">No session called a model in this range.</p>
      ) : (
        <Table label="Sessions" head={["Started (UTC)", "Harness", "Repository", "Turns", "Tokens", "Estimated cost", "Tool calls", "Denied"]}>
          {current.rows.map((row) => (
            <tr key={row.session_id} className="border-t border-border">
              <td className={`${FIRST} tabular-nums`}>
                <AppLink href={sessionHref(orgId, row.session_id, personId)}>{row.started_at.slice(0, 16).replace("T", " ")}</AppLink>
              </td>
              <td className="py-1.5 pl-3 text-right">
                {harnessName(row.harness)}
                <OutsideMark outside={row.outside} />
              </td>
              <td className="py-1.5 pl-3 text-right">{row.repo ?? "No repository"}</td>
              <td className={CELL}>{formatCount(row.turns)}</td>
              <td className={CELL}>{formatTokens(row.tokens_total)}</td>
              <td className={CELL}>{formatCost(row.estimated_microusd)}</td>
              <td className={CELL}>
                {formatCount(row.tool_calls)}
                {row.tool_failures > 0 ? ` (${formatCount(row.tool_failures)} failed)` : ""}
              </td>
              <td className={CELL}>{formatCount(row.denials)}</td>
            </tr>
          ))}
        </Table>
      )}
      <Notice error={current?.error ?? null} />
      {current?.next ? (
        <div>
          <Button variant="outline" className={pendingClass(busy) || undefined} disabled={busy} onClick={() => void more()}>
            Load more sessions
          </Button>
        </div>
      ) : null}
    </Section>
  );
}

const hasUsage = (usage: PersonUsage) =>
  usage.kpis.turns > 0 || usage.kpis.sessions > 0 || usage.kpis.active_minutes > 0 || usage.pressure.length > 0 || usage.trend.length > 0;

/**
 * The person view. `title` and `description` head it; `back` sits above the
 * heading. `nothingYet` is what an empty range says.
 */
export function PersonUsageView({
  api,
  org,
  personId,
  days: controlledDays,
  onDaysChange,
  title,
  description,
  back,
  nothingYet,
  version = 0,
  own = false,
  footer,
}: {
  api: ScreenProps["api"];
  org: ScreenProps["org"];
  personId: string;
  days?: Range;
  onDaysChange?: (days: Range) => void;
  title?: (usage: PersonUsage | null) => string;
  description?: (usage: PersonUsage | null) => string;
  back?: ReactNode;
  nothingYet: string;
  /** Changed to read the person again, after their data was deleted. */
  version?: number;
  /** The signed-in person's own page: what needs attention is theirs to fix, not to acknowledge. */
  own?: boolean;
  /** Below everything, whatever was read. */
  footer?: (usage: PersonUsage | null) => ReactNode;
}) {
  const [ownDays, setOwnDays] = useState<Range>(30);
  const days = controlledDays ?? ownDays;
  const setDays = onDaysChange ?? setOwnDays;
  const [metric, setMetric] = useState<PersonMetric>("sessions");
  const range = useMemo(() => rangeOf(days, Date.now()), [days]);
  const subject = `${org.id}:${personId}`;
  const key = `${subject}:${range.from}:${range.to}:${version}`;
  const [state, setState] = useState<{ subject: string; key: string; usage: PersonUsage | null; error: unknown } | null>(null);

  useEffect(() => {
    let live = true;
    api.telemetryPerson(org.id, personId, range).then(
      (usage) => live && setState({ subject, key, usage, error: null }),
      (failure: unknown) => live && setState({ subject, key, usage: null, error: failure }),
    );
    return () => {
      live = false;
    };
  }, [api, org.id, personId, range, subject, key]);

  // Keep showing the last answer for this person while a new range loads.
  const usage = state?.subject === subject ? state.usage : null;
  const error = state?.key === key ? state.error : null;
  const label = METRICS.find((item) => item.value === metric)?.label ?? metric;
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
    <section aria-labelledby="person-usage-title" className="flex flex-col gap-5">
      {back ? <div className="-mb-3 text-ui">{back}</div> : null}
      <Heading
        id="person-usage-title"
        title={title?.(usage) ?? "Usage"}
        description={description?.(usage) ?? `Agent work in ${org.name}, the last ${days} days.`}
        action={filters}
      />
      <FindingsPanel key={version} api={api} org={org} personId={personId} own={own} />
      <Notice error={error} />
      {usage === null ? (
        error ? null : (
          <SkeletonRegion label="Reading usage">
            <SkeletonRows rows={6} />
          </SkeletonRegion>
        )
      ) : !hasUsage(usage) ? (
        <p className="text-ui text-muted-foreground">{nothingYet}</p>
      ) : (
        <>
          <Kpis usage={usage} />
          <CostLedgerCards ledgers={usage.kpis.ledgers} />
          <Section title="Daily trend" action={<Segmented<PersonMetric> label="Trend metric" className={TRACK} value={metric} options={METRICS} onChange={setMetric} />}>
            <TrendChart
              from={usage.from}
              to={usage.to}
              rows={usage.trend.map((row) => ({ day: row.day, harness: row.harness, value: figure(row, metric) }))}
              label={label}
              format={(value) => formatFigure(value, metric)}
            />
          </Section>
          <HarnessTable usage={usage} />
          <Models usage={usage} />
          <Tools usage={usage} orgName={org.name} />
          <Pressure usage={usage} />
          <Accounts usage={usage} />
          <Sessions key={version} api={api} orgId={org.id} personId={personId} range={range} />
        </>
      )}
      {footer?.(usage)}
    </section>
  );
}

/** `/{org_id}/people/{person_id}`: someone in the caller's scope, opened from the People list. */
export function PersonUsageScreen({ api, org, personId, selfId }: ScreenProps & { personId: string }) {
  const admin = org.role === "org_owner" || org.role === "org_admin";
  const [version, setVersion] = useState(0);
  const back = (
    <span className="flex flex-wrap gap-4">
      <AppLink href={`/${org.id}/people`}>All people</AppLink>
      {admin ? <AppLink href={`/${org.id}/members`}>Membership and teams</AppLink> : null}
    </span>
  );
  return (
    <PersonUsageView
      api={api}
      org={org}
      personId={personId}
      back={back}
      title={(usage) => usage?.person.name || usage?.person.email || "Person"}
      description={(usage) =>
        `${usage?.person.name && usage.person.email && usage.person.email !== usage.person.name ? `${usage.person.email}. ` : ""}Agent work in ${org.name}.`
      }
      nothingYet="Nothing recorded for this person in this range."
      version={version}
      footer={(usage) =>
        org.role === "org_owner" ? (
          <DeleteAgentData
            api={api}
            orgId={org.id}
            personId={personId}
            own={personId === selfId}
            owner
            name={usage?.person.name || usage?.person.email || "this person"}
            onDeleted={() => setVersion((value) => value + 1)}
          />
        ) : null
      }
    />
  );
}
