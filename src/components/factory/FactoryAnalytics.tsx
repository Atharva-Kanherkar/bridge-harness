// What the Factory spent and how its work fared, over runs created in the
// last 7, 30 or 90 days: headline numbers as stat tiles (cost per pull
// request, first-pass and holdout catch rates, time to an attested pull
// request, attempts), then spend by stage and by model and failures by
// verification dimension as tables with an inline bar. Every number is also
// text, so the bars only carry size.
import { useEffect, useRef, useState } from "react";
import { ChartNoAxesColumn } from "lucide-react";
import { Card } from "@/components/ui/card";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { Segmented } from "@/components/ui/segmented";
import { SelectField } from "@/components/ui/select";
import { Skeleton, SkeletonRegion } from "@/components/ui/skeleton";
import { bridgeApi } from "../../api";
import { friendlyError } from "../../errors";
import { WORK_STAGE_LABEL, formatTokens } from "../../factoryCockpit";
import { ANALYTICS_WINDOWS, barPercent, dimensionFailures, formatCents, statTiles, windowSince, type AnalyticsWindow } from "../../factoryTeam";
import type { AnalyticsGetResult, FactorySpendBucket, FactoryWorkStage } from "../../protocol/generated/protocol";

export type AnalyticsApi = Pick<typeof bridgeApi, "factoryAnalytics">;

const ALL_REPOS = "";

export function FactoryAnalytics({ api, now = () => new Date() }: { api: AnalyticsApi; now?: () => Date }) {
  const [days, setDays] = useState<AnalyticsWindow>(30);
  const [repo, setRepo] = useState(ALL_REPOS);
  const [result, setResult] = useState<AnalyticsGetResult>();
  const [repos, setRepos] = useState<string[]>([]);
  const [error, setError] = useState<string>();
  // A clock, not an input: reading it again must not refetch.
  const clock = useRef(now);

  useEffect(() => {
    let live = true;
    api.factoryAnalytics({ since: windowSince(days, clock.current()), repoId: repo || undefined }).then(
      next => {
        if (!live) return;
        setResult(next);
        setRepos(next.repos);
        setError(undefined);
      },
      failure => { if (live) setError(friendlyError(failure, "Couldn't read Factory analytics.")); },
    );
    return () => { live = false; };
  }, [api, days, repo]);

  const repoOptions = [{ value: ALL_REPOS, label: "All repositories" }, ...repos.map(name => ({ value: name, label: name }))];
  return <section aria-label="Factory analytics" className="flex min-h-0 flex-col gap-3 p-4">
    <header className="flex flex-wrap items-center gap-2">
      <h2 className="text-ui font-medium">Analytics</h2>
      <div className="ml-auto flex items-center gap-2">
        <SelectField label="Repository" size="sm" value={repo} options={repoOptions} onChange={setRepo} />
        <Segmented label="Window" value={days} onChange={setDays}
          options={ANALYTICS_WINDOWS.map(value => ({ value, label: `${value} days` }))} />
      </div>
    </header>
    {error && <p role="alert" className="text-caption text-destructive">{error}</p>}
    {!result && !error && <SkeletonRegion label="Reading analytics"><Skeleton className="h-20 w-full" /><Skeleton className="h-40 w-full" /></SkeletonRegion>}
    {result && result.runs === 0 && <Empty>
      <EmptyHeader>
        <EmptyMedia variant="icon"><ChartNoAxesColumn aria-hidden /></EmptyMedia>
        <EmptyTitle>No Factory runs in the last {days} days</EmptyTitle>
        <EmptyDescription>Numbers appear once a run starts{repo ? ` in ${repo}` : ""}.</EmptyDescription>
      </EmptyHeader>
    </Empty>}
    {result && result.runs > 0 && <>
      <p className="text-caption text-muted-foreground tabular-nums">
        {result.runs} {result.runs === 1 ? "run" : "runs"}, {result.tasks} {result.tasks === 1 ? "task" : "tasks"}, {formatCents(result.costCents)} and {formatTokens(result.tokens)} tokens spent
      </p>
      <ul aria-label="Headline numbers" className="grid grid-cols-2 gap-2 md:grid-cols-5">
        {statTiles(result).map(tile => <li key={tile.label}>
          <Card className="h-full">
            <div className="flex flex-col gap-1 px-3 py-2.5">
              <span className="text-caption text-muted-foreground">{tile.label}</span>
              <span className="text-heading font-medium tabular-nums">{tile.value}</span>
              <span className="text-caption text-muted-foreground">{tile.detail}</span>
            </div>
          </Card>
        </li>)}
      </ul>
      <div className="grid gap-3 md:grid-cols-3">
        <SpendTable title="Spend by stage" buckets={result.spendByStage} label={key => WORK_STAGE_LABEL[key as FactoryWorkStage] ?? key} />
        <SpendTable title="Spend by model" buckets={result.spendByModel} label={key => key} />
        <FailureTable result={result} />
      </div>
    </>}
  </section>;
}

function Bar({ percent }: { percent: number }) {
  return <div aria-hidden className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
    <div className="h-full rounded-full bg-primary" style={{ width: `${percent}%` }} />
  </div>;
}

function SpendTable({ title, buckets, label }: { title: string; buckets: FactorySpendBucket[]; label: (key: string) => string }) {
  const largest = Math.max(0, ...buckets.map(bucket => bucket.costCents));
  return <Card aria-label={title}><div className="flex flex-col gap-1 px-3 py-2.5">
    <h3 className="text-caption font-medium text-muted-foreground">{title}</h3>
    {buckets.length === 0 ? <p className="text-caption text-muted-foreground">No metered turns.</p>
      : <table className="w-full text-caption">
        <thead className="sr-only"><tr><th>Name</th><th>Cost</th><th>Tokens</th><th>Turns</th></tr></thead>
        <tbody>
          {buckets.map(bucket => <tr key={bucket.key} className="align-top">
            <td className="w-full py-1 pr-3">
              <span className="block truncate">{label(bucket.key)}</span>
              <Bar percent={barPercent(bucket.costCents, largest)} />
            </td>
            <td className="py-1 pr-3 text-right whitespace-nowrap tabular-nums">{formatCents(bucket.costCents)}</td>
            <td className="py-1 pr-3 text-right whitespace-nowrap text-muted-foreground tabular-nums">{formatTokens(bucket.tokens)}</td>
            <td className="py-1 text-right whitespace-nowrap text-muted-foreground tabular-nums">{bucket.turns} {bucket.turns === 1 ? "turn" : "turns"}</td>
          </tr>)}
        </tbody>
      </table>}
  </div></Card>;
}

function FailureTable({ result }: { result: AnalyticsGetResult }) {
  const rows = dimensionFailures(result);
  const largest = Math.max(0, ...rows.map(row => row.failures));
  return <Card aria-label="Failures by dimension"><div className="flex flex-col gap-1 px-3 py-2.5">
    <h3 className="text-caption font-medium text-muted-foreground">Failures by dimension</h3>
    {largest === 0 ? <p className="text-caption text-muted-foreground">No check failed.</p>
      : <table className="w-full text-caption">
        <thead className="sr-only"><tr><th>Dimension</th><th>Failures</th></tr></thead>
        <tbody>
          {rows.map(row => <tr key={row.label} className="align-top">
            <td className="w-full py-1 pr-3">
              <span className="block truncate">{row.label}</span>
              <Bar percent={barPercent(row.failures, largest)} />
            </td>
            <td className="py-1 text-right whitespace-nowrap tabular-nums">{row.failures}</td>
          </tr>)}
        </tbody>
      </table>}
  </div></Card>;
}
