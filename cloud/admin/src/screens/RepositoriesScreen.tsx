import { useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { SelectField } from "@/components/ui/select";
import { pendingClass, SkeletonRegion, SkeletonRows } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import type { RepositoryList, RepositoryRow, RepositorySort } from "../api";
import type { ScreenProps } from "../Console";
import { usePath } from "../router";
import { failureRate, repositoryHref } from "../rollups";
import { AppLink, Heading, Notice } from "../ui";
import { formatCost, formatCount, formatTokens, harnessName, RANGES, type Range, rangeOf } from "../usage";
import { RepositoryScreen } from "./RepositoryScreen";

/**
 * Repositories (#1433): which codebases the caller's people work in with
 * agents, and what it costs there. `/{org_id}/repositories/{owner}/{name}`
 * opens one repository.
 */
export function RepositoriesScreen(props: ScreenProps) {
  const [, , , owner, name] = usePath().split("/");
  let repo: string | null = null;
  try {
    repo = owner && name ? `${decodeURIComponent(owner)}/${decodeURIComponent(name)}` : null;
  } catch {
    repo = null;
  }
  return repo ? <RepositoryScreen key={repo} {...props} repo={repo} /> : <RepositoriesList {...props} />;
}

const PAGE = 50;

const SORTS: { value: RepositorySort; label: string }[] = [
  { value: "tokens", label: "Most tokens" },
  { value: "sessions", label: "Most sessions" },
  { value: "people", label: "Most people" },
  { value: "billed", label: "Highest billed spend" },
  { value: "api_equivalent", label: "Highest API-equivalent" },
  { value: "name", label: "Name" },
];

const CELL = "px-3 py-2 text-right tabular-nums whitespace-nowrap";
const HEAD = "px-3 py-1.5 align-bottom font-normal whitespace-nowrap";

const money = (value: number | null) => (value === null ? "None" : formatCost(value));

function RepositoriesList({ api, org }: ScreenProps) {
  const [days, setDays] = useState<Range>(30);
  const [sort, setSort] = useState<RepositorySort>("tokens");
  const [list, setList] = useState<{ key: string; head: RepositoryList; rows: RepositoryRow[] } | null>(null);
  const [error, setError] = useState<{ key: string; value: unknown } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const seq = useRef(0);
  const range = useMemo(() => rangeOf(days, Date.now()), [days]);
  const admin = org.role === "org_owner" || org.role === "org_admin";
  const key = JSON.stringify({ org: org.id, ...range, sort });

  useEffect(() => {
    seq.current += 1;
    let live = true;
    api.telemetryRepositoryUsage(org.id, { ...range, sort, limit: PAGE }).then(
      (head) => {
        if (!live) return;
        setList({ key, head, rows: head.repositories });
        setError(null);
      },
      (failure: unknown) => live && setError({ key, value: failure }),
    );
    return () => {
      live = false;
    };
  }, [api, org.id, range, sort, key]);

  const shown = list;
  const stale = shown !== null && shown.key !== key;
  const activeError = error?.key === key ? error.value : null;
  const activity = (shown?.head.level ?? 0) >= 2;
  const more = async () => {
    const cursor = shown?.head.next_cursor;
    if (!shown || stale || !cursor || busy !== null) return;
    const at = seq.current;
    setBusy(key);
    try {
      const page = await api.telemetryRepositoryUsage(org.id, { ...range, sort, limit: PAGE, cursor });
      if (seq.current !== at) return;
      setList({ key: shown.key, head: page, rows: [...shown.rows, ...page.repositories] });
    } catch (failure) {
      if (seq.current === at) setError({ key, value: failure });
    } finally {
      if (seq.current === at) setBusy(null);
    }
  };

  const filters = (
    <div className="flex flex-wrap items-end gap-2">
      <SelectField label="Range" size="sm" className="w-36" value={String(days)} options={RANGES.map((value) => ({ value: String(value), label: `Last ${value} days` }))} onChange={(value) => setDays(Number(value) as Range)} />
      <SelectField label="Sort" size="sm" className="w-52" value={sort} options={SORTS} onChange={(value) => setSort(value as RepositorySort)} />
    </div>
  );

  const head = (title: string, note?: string, numeric = true) => (
    <th key={title} scope="col" className={cn(HEAD, numeric && "text-right")}>
      {title}
      {note ? <span className="block text-caption">{note}</span> : null}
    </th>
  );

  return (
    <section aria-labelledby="repositories-title" className="flex flex-col gap-4">
      <Heading
        id="repositories-title"
        title="Repositories"
        description="Which codebases people work in with agents, and what it costs there."
        action={filters}
      />
      <Notice error={activeError} />
      {shown === null ? (
        activeError ? null : (
          <SkeletonRegion label="Repositories">
            <SkeletonRows rows={5} />
          </SkeletonRegion>
        )
      ) : (
        <>
          {shown.head.level === 0 ? (
            <p className="text-ui text-muted-foreground">
              Agent telemetry is off, so nobody reports.{" "}
              {admin ? <AppLink href={`/${org.id}/policy`}>Turn it on in Policy</AppLink> : "An org owner or admin can turn it on."}
            </p>
          ) : null}
          {shown.rows.length === 0 ? (
            <p className="text-ui text-muted-foreground">No agent work in a repository in this range.</p>
          ) : (
            <div className={cn("overflow-x-auto rounded-card border border-border", stale && "opacity-60")} aria-busy={stale}>
              <table aria-label="Repositories" className="w-full text-left text-ui">
                <thead className="text-meta text-muted-foreground">
                  <tr className="border-b border-border">
                    {head("Repository", undefined, false)}
                    {head("People")}
                    {head("Sessions")}
                    {head("Tokens")}
                    {head("Billed spend", "API keys")}
                    {head("API-equivalent", "not billed")}
                    {head("Top harness", undefined, false)}
                    {head("Top model", undefined, false)}
                    {activity ? head("Tool failures") : null}
                    {activity ? head("Linked PRs") : null}
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {shown.rows.map((row) => (
                    <tr key={row.repo} data-repo={row.repo}>
                      <td className="px-3 py-2">
                        <AppLink href={repositoryHref(org.id, row.repo)} className="font-medium">
                          {row.repo}
                        </AppLink>
                      </td>
                      <td className={CELL}>{formatCount(row.people)}</td>
                      <td className={CELL}>{formatCount(row.sessions)}</td>
                      <td className={CELL}>{formatTokens(row.tokens)}</td>
                      <td className={CELL}>{money(row.billed_microusd)}</td>
                      <td className={CELL}>{money(row.api_equivalent_microusd)}</td>
                      <td className="px-3 py-2 whitespace-nowrap">{row.top_harness === null ? "None" : harnessName(row.top_harness)}</td>
                      <td className="px-3 py-2 whitespace-nowrap">{row.top_model ?? "None"}</td>
                      {activity ? <td className={CELL}>{failureRate(row)}</td> : null}
                      {activity ? <td className={CELL}>{formatCount(row.prs ?? 0)}</td> : null}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <div className="flex flex-wrap items-center gap-3 text-meta text-muted-foreground">
            <span>
              Showing {formatCount(shown.rows.length)} of {formatCount(shown.head.total)}. Work outside a repository is not listed.
              {activity ? "" : " Tool failures and pull requests are recorded from Activity."}
            </span>
            {shown.head.next_cursor ? (
              <Button variant="outline" size="sm" className={pendingClass(busy === key) || undefined} disabled={stale || busy !== null} onClick={() => void more()}>
                Load more
              </Button>
            ) : null}
          </div>
        </>
      )}
    </section>
  );
}
