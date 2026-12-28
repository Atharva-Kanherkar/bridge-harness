import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { SelectField } from "@/components/ui/select";
import { pendingClass, SkeletonRegion, SkeletonRows } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import type { Api, PeopleHarnessCell, PeopleList, PeopleRow, PersonStatus } from "../api";
import type { ScreenProps } from "../Console";
import { downloadCsv, toCsv } from "../csv";
import { usePath } from "../router";
import { AppLink, Heading, Notice } from "../ui";
import { exactTokens, formatCost, formatCount, formatPercent, formatTokens, harnessName, RANGES, type Range, rangeOf } from "../usage";
import { PersonUsageScreen } from "./PersonUsageScreen";

/**
 * The People list (#1430): everyone the organization records, or everyone in
 * the caller's teams, with a column group per agent harness. It is for
 * spotting who needs help or a different plan, so it sorts by active days and
 * never by tokens unless someone asks. `/{org_id}/people/{person_id}` opens
 * one person's page.
 */
export function PeopleUsageScreen(props: ScreenProps) {
  const raw = usePath().split("/")[3];
  let personId: string | null = null;
  try {
    personId = raw ? decodeURIComponent(raw) : null;
  } catch {
    personId = null;
  }
  return personId ? <PersonUsageScreen key={personId} {...props} personId={personId} /> : <PeopleUsageList {...props} />;
}

export const STATUS_LABELS: Record<PersonStatus, string> = {
  active: "Active",
  quiet: "Quiet",
  not_reporting: "Not reporting",
  never_reported: "Never reported",
};

const STATUS_HINTS: Record<PersonStatus, string> = {
  active: "Called a model in the last 14 days",
  quiet: "Reported in the last 14 days but called no model",
  not_reporting: "Nothing received in the last 14 days",
  never_reported: "Nothing received yet",
};

const STATUS_BADGE: Record<PersonStatus, "outline" | "muted" | "warning" | "dashed"> = {
  active: "outline",
  quiet: "muted",
  not_reporting: "warning",
  never_reported: "dashed",
};

const NOT_USED = "Not used";
const NONE = "None";

const PAGE = 50;
const EXPORT_PAGE = 200;

type Harnesses = PeopleList["harnesses"];

/** One column of the list: what it says on screen, in the CSV, and what it sorts by. */
export interface PeopleColumn {
  id: string;
  /** The harness group it sits under, or null for the person columns. */
  group: string | null;
  header: string;
  /** A short line under the header. */
  note?: string;
  sort: string | null;
  numeric: boolean;
  text: (row: PeopleRow) => string;
  cell?: (row: PeopleRow) => ReactNode;
}

const cellOf = (row: PeopleRow, harness: string | null) => row.by_harness.find((entry) => entry.harness === harness);

function harnessColumns(item: Harnesses[number]): PeopleColumn[] {
  const name = harnessName(item.harness);
  const key = item.harness ?? "";
  const column = (id: string, header: string, text: (entry: PeopleHarnessCell) => string, note?: string): PeopleColumn => ({
    id: `${id}:${key}`,
    group: name,
    header,
    note,
    sort: `${id}:${key}`,
    numeric: true,
    text: (row) => {
      const entry = cellOf(row, item.harness);
      return entry ? text(entry) : NOT_USED;
    },
  });
  const used = (entry: PeopleHarnessCell) => entry.turns > 0;
  return [
    {
      // Short on screen, whole in the CSV.
      ...column("tokens", "Tokens", (entry) => (used(entry) ? exactTokens(entry.tokens) : NONE)),
      cell: (row) => {
        const entry = cellOf(row, item.harness);
        if (!entry) return NOT_USED;
        return used(entry) ? formatTokens(entry.tokens) : NONE;
      },
    },
    ...(item.api_key
      ? [column("billed", "Billed", (entry) => (entry.api_key_turns > 0 ? formatCost(entry.billed_microusd) : NONE), "API keys")]
      : []),
    ...(item.subscription
      ? [
          column(
            "api_equivalent",
            "API-equivalent",
            (entry) => (entry.subscription_turns > 0 ? formatCost(entry.api_equivalent_microusd) : NONE),
            "Not billed",
          ),
        ]
      : []),
    column("peak_7d", "7-day peak", (entry) => formatPercent(entry.peak_7d)),
    column("five_hour_hits", "5-hour hits", (entry) => (entry.five_hour_hits === null ? formatPercent(null) : formatCount(entry.five_hour_hits))),
  ];
}

const personLabel = (row: PeopleRow) => row.name || row.email || row.person_id;

/** Every column the list shows, in order: the person, then a group per harness. */
export function peopleColumns(harnesses: Harnesses, orgId: string): PeopleColumn[] {
  return [
    {
      id: "person",
      group: null,
      header: "Person",
      sort: "name",
      numeric: false,
      text: personLabel,
      cell: (row) => (
        <div className="flex min-w-40 flex-col">
          <span className="flex items-center gap-2">
            <AppLink href={`/${orgId}/people/${encodeURIComponent(row.person_id)}`} className="font-medium wrap-anywhere">
              {personLabel(row)}
            </AppLink>
            {row.service ? (
              <Badge variant="muted" title="An ingest key's identity, such as a CI pipeline. Not a managed person.">
                Service
              </Badge>
            ) : null}
          </span>
          {row.email && row.email !== personLabel(row) ? <span className="text-meta text-muted-foreground">{row.email}</span> : null}
        </div>
      ),
    },
    {
      id: "teams",
      group: null,
      header: "Teams",
      sort: null,
      numeric: false,
      text: (row) => (row.teams.length > 0 ? row.teams.map((team) => team.name).join(", ") : "No team"),
    },
    {
      id: "status",
      group: null,
      header: "Status",
      sort: "status",
      numeric: false,
      text: (row) => STATUS_LABELS[row.status],
      cell: (row) => (
        <div className="flex flex-col items-start gap-0.5" title={STATUS_HINTS[row.status]}>
          <Badge variant={STATUS_BADGE[row.status]}>{STATUS_LABELS[row.status]}</Badge>
          {!row.signed_in && row.status !== "active" ? <span className="text-meta text-muted-foreground">Not signed in</span> : null}
        </div>
      ),
    },
    { id: "active_days", group: null, header: "Active days", sort: "active_days", numeric: true, text: (row) => formatCount(row.active_days) },
    { id: "sessions", group: null, header: "Sessions", sort: "sessions", numeric: true, text: (row) => formatCount(row.sessions) },
    { id: "top_model", group: null, header: "Top model", sort: "top_model", numeric: false, text: (row) => row.top_model ?? NONE },
    ...harnesses.flatMap(harnessColumns),
  ];
}

/** "Not billed" reads "not billed" inside a header; "API keys" keeps its capitals. */
const inHeader = (note: string) => (note.slice(1, 2) === note.slice(1, 2).toLowerCase() ? note.charAt(0).toLowerCase() + note.slice(1) : note);

/**
 * The list as CSV: the columns on screen, in their order, a harness column
 * named with its harness. The Person cell shows a name over an email, so the
 * CSV gives the email its own column.
 */
export function peopleCsv(columns: PeopleColumn[], rows: PeopleRow[]): string {
  const header = columns.flatMap((column) => {
    if (column.id === "person") return [column.header, "Email"];
    return [column.group ? `${column.group} ${column.header}${column.note ? ` (${inHeader(column.note)})` : ""}` : column.header];
  });
  const line = (row: PeopleRow) => columns.flatMap((column) => (column.id === "person" ? [column.text(row), row.email ?? ""] : [column.text(row)]));
  return toCsv([header, ...rows.map(line)]);
}

const defaultDir = (sort: string) => (sort === "name" ? "asc" : "desc");

async function everyRow(
  api: Api,
  orgId: string,
  query: Parameters<Api["telemetryPeople"]>[1],
): Promise<{ harnesses: Harnesses; rows: PeopleRow[] }> {
  const rows: PeopleRow[] = [];
  const seen = new Set<string>();
  let harnesses: Harnesses = [];
  let cursor: string | undefined;
  let first = true;
  do {
    const page = await api.telemetryPeople(orgId, { ...query, limit: EXPORT_PAGE, cursor });
    if (first) {
      harnesses = page.harnesses;
      first = false;
    }
    rows.push(...page.people);
    const next = page.next_cursor ?? undefined;
    if (next !== undefined) {
      if (seen.has(next)) throw new Error("Export stopped because the server returned a repeated cursor.");
      seen.add(next);
    }
    cursor = next;
  } while (cursor);
  return { harnesses, rows };
}

function PeopleUsageList({ api, org }: ScreenProps) {
  const [days, setDays] = useState<Range>(30);
  const [team, setTeam] = useState("");
  const [sort, setSort] = useState<{ key: string; dir: "asc" | "desc" }>({ key: "active_days", dir: "desc" });
  const [list, setList] = useState<{ orgId: string; key: string; head: PeopleList; rows: PeopleRow[] } | null>(null);
  const [error, setError] = useState<{ key: string; value: unknown } | null>(null);
  const [busy, setBusy] = useState<{ key: string; kind: "more" | "export" } | null>(null);
  const [teams, setTeams] = useState<{ id: string; name: string }[]>([]);
  const requestSeq = useRef(0);
  const range = useMemo(() => rangeOf(days, Date.now()), [days]);
  const admin = org.role === "org_owner" || org.role === "org_admin";
  const query = useMemo(
    () => ({ ...range, team: team || undefined, sort: sort.key, dir: sort.dir }),
    [range, team, sort],
  );
  const key = JSON.stringify({ orgId: org.id, ...query });

  useEffect(() => {
    requestSeq.current += 1;
    let live = true;
    api.telemetryPeople(org.id, { ...query, limit: PAGE }).then(
      (head) => {
        if (!live) return;
        setList({ orgId: org.id, key, head, rows: head.people });
        setError(null);
      },
      (failure: unknown) => live && setError({ key, value: failure }),
    );
    return () => {
      live = false;
      requestSeq.current += 1;
    };
  }, [api, org.id, query, key]);

  const selectedTeam = useRef(team);
  useEffect(() => {
    selectedTeam.current = team;
  }, [team]);
  useEffect(() => {
    let live = true;
    Promise.all([api.telemetryTeams(org.id, range), admin ? Promise.resolve(null) : api.telemetryAccess(org.id)]).then(
      ([answer, access]) => {
        if (!live) return;
        const allowed = access === null ? null : new Set(typeof access.scope === "object" ? access.scope.teams : []);
        const next = answer.teams
          .filter((row): row is typeof row & { name: string } => row.name !== null && (allowed === null || allowed.has(row.team_id)))
          .map((row) => ({ id: row.team_id, name: row.name }));
        const current = selectedTeam.current;
        setTeams((prev) =>
          (current && !next.some((item) => item.id === current)
            ? [...next, prev.find((item) => item.id === current) ?? { id: current, name: current }]
            : next
          ).sort((a, b) => a.name.localeCompare(b.name)),
        );
      },
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [api, org.id, range, admin]);

  const shown = list?.orgId === org.id ? list : null;
  const activeError = error?.key === key ? error.value : null;
  const activeBusy = busy?.key === key ? busy.kind : null;
  const stale = shown !== null && shown.key !== key;
  const loading = stale && activeError === null;
  const columns = useMemo(() => (shown ? peopleColumns(shown.head.harnesses, org.id) : []), [shown, org.id]);
  const groups = useMemo(() => {
    const out: { group: string | null; span: number }[] = [];
    for (const column of columns) {
      const last = out.at(-1);
      if (last && last.group === column.group) last.span += 1;
      else out.push({ group: column.group, span: 1 });
    }
    return out;
  }, [columns]);

  const sortBy = (next: string) =>
    setSort((current) => (current.key === next ? { key: next, dir: current.dir === "asc" ? "desc" : "asc" } : { key: next, dir: defaultDir(next) }));

  const more = async () => {
    const cursor = shown?.head.next_cursor;
    if (!shown || shown.key !== key || !cursor || activeBusy !== null) return;
    const seq = requestSeq.current;
    const snapshot = shown;
    setBusy({ key, kind: "more" });
    try {
      const page = await api.telemetryPeople(org.id, { ...query, limit: PAGE, cursor });
      if (requestSeq.current !== seq) return;
      setList({ orgId: snapshot.orgId, key: snapshot.key, head: page, rows: [...snapshot.rows, ...page.people] });
      setError(null);
    } catch (failure) {
      if (requestSeq.current === seq) setError({ key, value: failure });
    } finally {
      if (requestSeq.current === seq) setBusy(null);
    }
  };

  const exportCsv = async () => {
    if (!shown || shown.key !== key || activeBusy !== null) return;
    const seq = requestSeq.current;
    const { from, to } = range;
    setBusy({ key, kind: "export" });
    try {
      const exported = await everyRow(api, org.id, query);
      if (requestSeq.current !== seq) return;
      downloadCsv(peopleCsv(peopleColumns(exported.harnesses, org.id), exported.rows), `bridge-people-${from}-to-${to}.csv`);
      setError(null);
    } catch (failure) {
      if (requestSeq.current === seq) setError({ key, value: failure });
    } finally {
      if (requestSeq.current === seq) setBusy(null);
    }
  };

  const filters = (
    <div className="flex flex-wrap items-center gap-2">
      <SelectField
        label="Range"
        className="w-36"
        value={String(days)}
        options={RANGES.map((value) => ({ value: String(value), label: `Last ${value} days` }))}
        onChange={(value) => setDays(Number(value) as Range)}
      />
      {teams.length > 0 ? (
        <SelectField
          label="Team"
          className="w-44"
          value={team}
          options={[{ value: "", label: "All teams" }, ...teams.map((item) => ({ value: item.id, label: item.name }))]}
          onChange={setTeam}
        />
      ) : null}
      <Button
        variant="outline"
        className={pendingClass(activeBusy === "export") || undefined}
        disabled={!shown || stale || activeBusy !== null}
        onClick={() => void exportCsv()}
      >
        Export CSV
      </Button>
    </div>
  );

  return (
    <section aria-labelledby="people-usage-title" className="flex flex-col gap-4">
      <Heading
        id="people-usage-title"
        title="People"
        description="Who works with which agents, what it costs, and where plan limits pinch. Sorted by active days to spot who needs help."
        action={filters}
      />
      <Notice error={activeError} />
      {shown === null ? (
        activeError ? null : (
          <SkeletonRegion label="People">
            <SkeletonRows rows={6} />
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
            <p className="text-ui text-muted-foreground">Nobody to show for this team in this range.</p>
          ) : (
            <div className={cn("overflow-x-auto rounded-card border border-border", loading && "opacity-60")} aria-busy={loading}>
              <table aria-label="People" className="w-full text-left text-ui">
                <thead className="text-meta text-muted-foreground">
                  <tr className="border-b border-border">
                    {groups.map((item, index) => (
                      <th
                        key={`${item.group ?? ""}:${index}`}
                        scope="colgroup"
                        colSpan={item.span}
                        className={cn("px-3 pt-2 pb-1 font-medium text-foreground", item.group && "border-l border-border")}
                      >
                        {item.group ?? ""}
                      </th>
                    ))}
                  </tr>
                  <tr className="border-b border-border">
                    {columns.map((column, index) => {
                      const current = column.sort !== null && sort.key === column.sort;
                      const firstOfGroup = column.group !== null && columns[index - 1]?.group !== column.group;
                      return (
                        <th
                          key={column.id}
                          scope="col"
                          aria-sort={current ? (sort.dir === "asc" ? "ascending" : "descending") : undefined}
                          className={cn(
                            "px-3 py-1.5 align-bottom font-normal whitespace-nowrap",
                            column.numeric && "text-right",
                            firstOfGroup && "border-l border-border",
                            index === 0 && "sticky left-0 z-10 bg-background",
                          )}
                        >
                          {column.sort ? (
                            <button
                              type="button"
                              className={cn(
                                "inline-flex items-center gap-1 rounded-control outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring",
                                current && "text-foreground",
                              )}
                              onClick={() => sortBy(column.sort ?? "")}
                            >
                              {column.header}
                              <span aria-hidden="true" className="w-2 text-caption">
                                {current ? (sort.dir === "asc" ? "↑" : "↓") : ""}
                              </span>
                            </button>
                          ) : (
                            column.header
                          )}
                          {column.note ? <span className="block text-caption">{column.note}</span> : null}
                        </th>
                      );
                    })}
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {shown.rows.map((row) => (
                    <tr key={row.person_id} data-person={row.person_id}>
                      {columns.map((column, index) => {
                        const text = column.text(row);
                        const quiet = text === NOT_USED || text === NONE;
                        const firstOfGroup = column.group !== null && columns[index - 1]?.group !== column.group;
                        return (
                          <td
                            key={column.id}
                            className={cn(
                              "px-3 py-2 align-top",
                              column.numeric && "text-right tabular-nums",
                              (column.numeric || column.id === "top_model") && "whitespace-nowrap",
                              quiet && "text-muted-foreground",
                              firstOfGroup && "border-l border-border",
                              index === 0 && "sticky left-0 z-10 bg-background",
                            )}
                          >
                            {column.cell ? column.cell(row) : text}
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <div className="flex flex-wrap items-center gap-3 text-meta text-muted-foreground">
            <span>
              Showing {formatCount(shown.rows.length)} of {formatCount(shown.head.total)}. Sessions count only those that called a
              model. Status reads the last 14 days.
            </span>
            {shown.head.next_cursor ? (
              <Button
                variant="outline"
                className={pendingClass(activeBusy === "more") || undefined}
                disabled={stale || activeBusy !== null}
                onClick={() => void more()}
              >
                Load more
              </Button>
            ) : null}
            {admin ? (
              <AppLink href={`/${org.id}/members`} className="ml-auto">
                Manage members
              </AppLink>
            ) : null}
          </div>
        </>
      )}
    </section>
  );
}

