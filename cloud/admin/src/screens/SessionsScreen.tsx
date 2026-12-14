import { type FormEvent, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { SelectField } from "@/components/ui/select";
import { pendingClass, SkeletonRegion, SkeletonRows } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import type { PromptSearch, SessionListRow, SessionSort, SessionsPage, TelemetryLevel } from "../api";
import type { ScreenProps } from "../Console";
import { usePath } from "../router";
import { durationLabel, sessionHref, startedLabel } from "../sessions";
import { levelName } from "../telemetry";
import { OutsideMark } from "../ledgers";
import { AppLink, Heading, Notice } from "../ui";
import { formatCost, formatCount, formatTokens, harnessName, RANGES, type Range, rangeOf } from "../usage";
import { SessionTimelineScreen } from "./SessionTimelineScreen";

/**
 * The sessions explorer (#1432): every session in the caller's scope, with
 * filters and sorts the server applies, and prompt search from Prompts up.
 * `/{org_id}/sessions/{session_id}?person={person_id}` opens one session's
 * timeline. A member sees only their own sessions.
 */
export function SessionsScreen(props: ScreenProps) {
  const raw = usePath().split("/")[3];
  let sessionId: string | null = null;
  try {
    sessionId = raw ? decodeURIComponent(raw) : null;
  } catch {
    sessionId = null;
  }
  if (!sessionId) return <SessionsList {...props} />;
  const personId = new URLSearchParams(window.location.search).get("person");
  return <SessionTimelineScreen key={`${sessionId}:${personId ?? ""}`} {...props} sessionId={sessionId} personId={personId} />;
}

const PAGE = 50;

const SORTS: { value: SessionSort; label: string }[] = [
  { value: "started", label: "Newest first" },
  { value: "cost", label: "Highest cost first" },
  { value: "duration", label: "Longest first" },
];

const HARNESSES = ["claude", "codex", "opencode", "cursor", "antigravity", "gemini", "pi", "grok", "other"];

const personLabel = (row: { name: string | null; email: string | null; person_id: string }) => row.name || row.email || row.person_id;

const CELL = "px-3 py-2 text-right tabular-nums whitespace-nowrap";
const TEXT_CELL = "px-3 py-2 whitespace-nowrap";

interface Filters {
  days: Range;
  person: string;
  team: string;
  harness: string;
  repo: string;
  text: boolean;
  sort: SessionSort;
}

const NO_FILTERS: Filters = { days: 30, person: "", team: "", harness: "", repo: "", text: false, sort: "started" };

function SessionsList({ api, org, selfId }: ScreenProps) {
  const admin = org.role === "org_owner" || org.role === "org_admin";
  const names = admin || org.teamAdmin === true;
  const [filters, setFilters] = useState<Filters>(NO_FILTERS);
  const [list, setList] = useState<{ key: string; head: SessionsPage; rows: SessionListRow[] } | null>(null);
  const [error, setError] = useState<{ key: string; value: unknown } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [people, setPeople] = useState<{ id: string; name: string }[]>([]);
  const [teams, setTeams] = useState<{ id: string; name: string }[]>([]);
  const [repos, setRepos] = useState<string[]>([]);
  const requestSeq = useRef(0);
  const range = useMemo(() => rangeOf(filters.days, Date.now()), [filters.days]);
  const query = useMemo(
    () => ({
      ...range,
      person_id: filters.person || undefined,
      team: filters.team || undefined,
      harness: filters.harness || undefined,
      repo: filters.repo || undefined,
      text: filters.text,
      sort: filters.sort,
    }),
    [range, filters],
  );
  const key = JSON.stringify({ orgId: org.id, ...query });
  const set = (patch: Partial<Filters>) => setFilters((current) => ({ ...current, ...patch }));

  useEffect(() => {
    requestSeq.current += 1;
    let live = true;
    api.telemetrySessionList(org.id, { ...query, limit: PAGE }).then(
      (head) => {
        if (!live) return;
        setList({ key, head, rows: head.sessions });
        setError(null);
      },
      (failure: unknown) => live && setError({ key, value: failure }),
    );
    return () => {
      live = false;
      requestSeq.current += 1;
    };
  }, [api, org.id, query, key]);

  // What the filters offer: people and teams in scope for those who see others, and repositories with work.
  useEffect(() => {
    let live = true;
    const quiet = () => undefined;
    api.telemetryRepositories(org.id, range).then(
      (answer) => live && setRepos(answer.repositories.flatMap((row) => (row.repo ? [row.repo] : [])).sort()),
      quiet,
    );
    if (names) {
      api.telemetryPeople(org.id, { ...range, sort: "name", dir: "asc", limit: 200 }).then(
        (answer) => live && setPeople(answer.people.map((row) => ({ id: row.person_id, name: personLabel(row) }))),
        quiet,
      );
      Promise.all([api.telemetryTeams(org.id, range), admin ? Promise.resolve(null) : api.telemetryAccess(org.id)]).then(([answer, access]) => {
        if (!live) return;
        const allowed = access === null ? null : new Set(typeof access.scope === "object" ? access.scope.teams : []);
        setTeams(
          answer.teams
            .filter((row): row is typeof row & { name: string } => row.name !== null && (allowed === null || allowed.has(row.team_id)))
            .map((row) => ({ id: row.team_id, name: row.name }))
            .sort((a, b) => a.name.localeCompare(b.name)),
        );
      }, quiet);
    }
    return () => {
      live = false;
    };
  }, [api, org.id, range, names, admin]);

  const shown = list;
  const activeError = error?.key === key ? error.value : null;
  const stale = shown !== null && shown.key !== key;
  const loading = stale && activeError === null;
  const level = shown?.head.level ?? null;

  const more = async () => {
    const cursor = shown?.head.next_cursor;
    if (!shown || stale || !cursor || busy !== null) return;
    const seq = requestSeq.current;
    const snapshot = shown;
    setBusy(key);
    try {
      const page = await api.telemetrySessionList(org.id, { ...query, limit: PAGE, cursor });
      if (requestSeq.current !== seq) return;
      setList({ key: snapshot.key, head: page, rows: [...snapshot.rows, ...page.sessions] });
      setError(null);
    } catch (failure) {
      if (requestSeq.current === seq) setError({ key, value: failure });
    } finally {
      if (requestSeq.current === seq) setBusy(null);
    }
  };

  const options = (all: string, items: { value: string; label: string }[], current: string) => {
    const known = current === "" || items.some((item) => item.value === current);
    return [{ value: "", label: all }, ...items, ...(known ? [] : [{ value: current, label: current }])];
  };

  const controls = (
    <div className="flex flex-wrap items-end gap-2">
      <SelectField
        label="Range"
        size="sm"
        className="w-36"
        value={String(filters.days)}
        options={RANGES.map((value) => ({ value: String(value), label: `Last ${value} days` }))}
        onChange={(value) => set({ days: Number(value) as Range })}
      />
      <SelectField label="Sort" size="sm" className="w-44" value={filters.sort} options={SORTS} onChange={(value) => set({ sort: value as SessionSort })} />
    </div>
  );

  return (
    <section aria-labelledby="sessions-title" className="flex flex-col gap-4">
      <Heading
        id="sessions-title"
        title="Sessions"
        description={
          names
            ? "Every agent session in your scope. Open one to read it turn by turn: tools, approvals, the pull request and, where the policy allows, the prompts."
            : "Your own agent sessions. Open one to read it turn by turn."
        }
        action={controls}
      />
      <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Filters">
        {names && people.length > 0 ? (
          <SelectField
            label="Person"
            size="sm"
            className="w-48"
            value={filters.person}
            options={options("Everyone", people.map((item) => ({ value: item.id, label: item.name })), filters.person)}
            onChange={(value) => set({ person: value })}
          />
        ) : null}
        {names && teams.length > 0 ? (
          <SelectField
            label="Team"
            size="sm"
            className="w-44"
            value={filters.team}
            options={options("All teams", teams.map((item) => ({ value: item.id, label: item.name })), filters.team)}
            onChange={(value) => set({ team: value })}
          />
        ) : null}
        <SelectField
          label="Harness"
          size="sm"
          className="w-40"
          value={filters.harness}
          options={options("All harnesses", HARNESSES.map((value) => ({ value, label: harnessName(value) })), filters.harness)}
          onChange={(value) => set({ harness: value })}
        />
        {repos.length > 0 ? (
          <SelectField
            label="Repository"
            size="sm"
            className="w-52"
            value={filters.repo}
            options={options("All repositories", repos.map((value) => ({ value, label: value })), filters.repo)}
            onChange={(value) => set({ repo: value })}
          />
        ) : null}
        {level !== null && level >= 3 ? (
          <label className="flex items-center gap-2 text-ui">
            <Checkbox checked={filters.text} onCheckedChange={(checked) => set({ text: checked === true })} />
            Only with text
          </label>
        ) : null}
      </div>
      {level !== null && level >= 3 ? <PromptSearchBox api={api} orgId={org.id} range={range} selfId={selfId} names={names} /> : null}
      <Notice error={activeError} />
      {shown === null ? (
        activeError ? null : (
          <SkeletonRegion label="Sessions">
            <SkeletonRows rows={6} />
          </SkeletonRegion>
        )
      ) : (
        <>
          <LevelLine level={shown.head.level} orgId={org.id} admin={admin} />
          {shown.rows.length === 0 ? (
            <p className="text-ui text-muted-foreground">No session matches these filters in this range.</p>
          ) : (
            <div className={cn("overflow-x-auto rounded-card border border-border", loading && "opacity-60")} aria-busy={loading}>
              <SessionsTable rows={shown.rows} orgId={org.id} names={names} level={shown.head.level} />
            </div>
          )}
          <div className="flex flex-wrap items-center gap-3 text-meta text-muted-foreground">
            <span>
              Showing {formatCount(shown.rows.length)} {shown.rows.length === 1 ? "session" : "sessions"}. Cost is estimated at list prices.
            </span>
            {shown.head.next_cursor ? (
              <Button
                variant="outline"
                size="sm"
                className={pendingClass(busy === key) || undefined}
                disabled={stale || busy !== null}
                onClick={() => void more()}
              >
                Load more
              </Button>
            ) : null}
          </div>
        </>
      )}
    </section>
  );
}

/** What the organization's level leaves out, said once above the list. */
function LevelLine({ level, orgId, admin }: { level: TelemetryLevel; orgId: string; admin: boolean }) {
  if (level >= 3) return null;
  const words =
    level === 0
      ? "Agent telemetry is off, so no session is recorded."
      : `This organization records ${levelName(level)}, so prompts are not recorded${level === 1 ? ", nor tools and approvals" : ""}.`;
  return (
    <p className="text-ui text-muted-foreground">
      {words} {admin ? <AppLink href={`/${orgId}/policy`}>Change it in Policy</AppLink> : null}
    </p>
  );
}

function SessionsTable({ rows, orgId, names, level }: { rows: SessionListRow[]; orgId: string; names: boolean; level: TelemetryLevel }) {
  const head = [
    "Session",
    ...(names ? ["Person"] : []),
    "Turns",
    "Tokens",
    "Estimated cost",
    "Tool calls",
    "Denied",
    "Duration",
    ...(level >= 3 ? ["Text"] : []),
  ];
  const numeric = new Set(["Turns", "Tokens", "Estimated cost", "Tool calls", "Denied", "Duration"]);
  return (
    <table aria-label="Sessions" className="w-full text-left text-ui">
      <thead className="text-meta text-muted-foreground">
        <tr className="border-b border-border">
          {head.map((label) => (
            <th key={label} scope="col" className={cn("px-3 py-1.5 font-normal whitespace-nowrap", numeric.has(label) && "text-right")}>
              {label}
            </th>
          ))}
        </tr>
      </thead>
      <tbody className="divide-y divide-border">
        {rows.map((row) => (
          <tr key={`${row.person_id}:${row.session_id}`} data-session={row.session_id}>
            {/* Second lines keep twelve figures inside the page: where the session ran, and the person's teams. */}
            <td className={TEXT_CELL}>
              <AppLink href={sessionHref(orgId, row.session_id, row.person_id)} className="font-medium tabular-nums">
                {startedLabel(row.started_at)}
              </AppLink>
              <span className="block text-meta text-muted-foreground">
                {harnessName(row.harness)}, {row.repo ?? "no repository"}
                <OutsideMark outside={row.outside} />
              </span>
            </td>
            {names ? (
              <td className={TEXT_CELL}>
                {personLabel(row)}
                <span className="block text-meta text-muted-foreground">
                  {row.teams.length > 0 ? row.teams.map((team) => team.name).join(", ") : "No team"}
                </span>
              </td>
            ) : null}
            <td className={CELL}>{formatCount(row.turns)}</td>
            <td className={CELL}>{formatTokens(row.tokens_total)}</td>
            <td className={CELL}>{formatCost(row.estimated_microusd)}</td>
            <td className={CELL}>
              {formatCount(row.tool_calls)}
              {row.tool_failures > 0 ? ` (${formatCount(row.tool_failures)} failed)` : ""}
            </td>
            <td className={CELL}>{formatCount(row.denials)}</td>
            <td className={cn(CELL, row.duration_ms === null && "text-muted-foreground")}>{durationLabel(row.duration_ms)}</td>
            {level >= 3 ? (
              <td className={cn(TEXT_CELL, row.has_text !== true && "text-muted-foreground")}>
                {row.has_text === true ? "Captured" : row.has_text === false ? "None" : ""}
              </td>
            ) : null}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** Matched words marked as text, never as markup. */
export function Snippet({ parts }: { parts: { text: string; match: boolean }[] }) {
  return (
    <span className="whitespace-pre-wrap">
      {parts.map((part, index) =>
        part.match ? (
          <mark key={index} className="bg-transparent font-semibold text-inherit underline decoration-muted-foreground/50 underline-offset-2">
            {part.text}
          </mark>
        ) : (
          <span key={index}>{part.text}</span>
        ),
      )}
    </span>
  );
}

/**
 * Search prompt text at Prompts and above. Every search, every page of it, is
 * a row in the audit log, so it runs only when someone presses Search.
 */
function PromptSearchBox({
  api,
  orgId,
  range,
  selfId,
  names,
}: {
  api: ScreenProps["api"];
  orgId: string;
  range: { from: string; to: string };
  selfId: string;
  names: boolean;
}) {
  const [draft, setDraft] = useState("");
  const [result, setResult] = useState<{ q: string; page: PromptSearch; rows: PromptSearch["results"] } | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState<"search" | "more" | null>(null);

  const run = async (event: FormEvent) => {
    event.preventDefault();
    const q = draft.trim();
    if (!q || busy) return;
    setBusy("search");
    try {
      const page = await api.telemetrySearch(orgId, { q, ...range });
      setResult({ q, page, rows: page.results });
      setError(null);
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(null);
    }
  };

  const more = async () => {
    const cursor = result?.page.next_cursor;
    if (!result || !cursor || busy) return;
    setBusy("more");
    try {
      const page = await api.telemetrySearch(orgId, { q: result.q, ...range, cursor });
      setResult({ q: result.q, page, rows: [...result.rows, ...page.results] });
      setError(null);
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="flex flex-col gap-3 rounded-card border border-border p-4">
      <form className="flex flex-wrap items-end gap-2" role="search" aria-label="Search prompts" onSubmit={(event) => void run(event)}>
        <div className="flex min-w-64 flex-1 flex-col gap-1">
          <Label htmlFor="prompt-search">Search prompts</Label>
          <Input
            id="prompt-search"
            type="search"
            size="sm"
            maxLength={200}
            value={draft}
            placeholder="Words a prompt contains"
            onChange={(event) => setDraft(event.target.value)}
          />
        </div>
        <Button type="submit" size="sm" variant="outline" className={pendingClass(busy === "search") || undefined} disabled={!draft.trim() || busy !== null}>
          Search
        </Button>
        {result ? (
          <Button type="button" size="sm" variant="ghost" onClick={() => setResult(null)}>
            Clear
          </Button>
        ) : null}
      </form>
      <p className="text-meta text-muted-foreground">
        {names ? "Searches prompts you may read in this range." : "Searches your own prompts in this range."} Every search is recorded in the
        audit log.
      </p>
      <Notice error={error} />
      {result ? (
        <div className="flex flex-col gap-2">
          <p className="text-meta text-muted-foreground" role="status">
            {result.page.total === 0
              ? `No prompt has every word of "${result.q}".`
              : `${formatCount(result.page.total)} ${result.page.total === 1 ? "prompt matches" : "prompts match"} "${result.q}".`}
          </p>
          {result.rows.length > 0 ? (
            <ul aria-label="Matching prompts" className="flex flex-col divide-y divide-border">
              {result.rows.map((hit) => (
                <li key={hit.event_id} className="flex flex-col gap-1 py-2">
                  <div className="flex flex-wrap items-center gap-x-3 text-meta text-muted-foreground">
                    <span className="tabular-nums">{startedLabel(hit.at)}</span>
                    {names ? <span>{hit.person_id === selfId ? "You" : personLabel(hit)}</span> : null}
                    {hit.session_id ? (
                      <AppLink href={sessionHref(orgId, hit.session_id, hit.person_id)} className="text-foreground">
                        Open session
                      </AppLink>
                    ) : (
                      <span>No session</span>
                    )}
                  </div>
                  <p className="text-ui">
                    <Snippet parts={hit.snippet} />
                  </p>
                </li>
              ))}
            </ul>
          ) : null}
          {result.page.next_cursor ? (
            <div>
              <Button variant="outline" size="sm" className={pendingClass(busy === "more") || undefined} disabled={busy !== null} onClick={() => void more()}>
                More matches
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
