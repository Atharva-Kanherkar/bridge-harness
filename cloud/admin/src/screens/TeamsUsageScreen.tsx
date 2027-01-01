import { useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { SelectField } from "@/components/ui/select";
import { pendingClass, SkeletonRegion, SkeletonRows } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import type { Attribution, TeamUsageList, TeamUsageRow } from "../api";
import type { ScreenProps } from "../Console";
import { runsOrg, runsUsage } from "../roles";
import { usePath } from "../router";
import { AttributionSwitch, attributionOf, PERSON_COUNTS_NOTE, rememberAttribution, TeamTable } from "../rollups";
import { AppLink, Heading, Notice } from "../ui";
import { formatCount, RANGES, type Range, rangeOf } from "../usage";
import { TeamUsageScreen } from "./TeamUsageScreen";

/**
 * Team usage (#1433): every team in the caller's scope side by side, child
 * teams under their parent. Work stays with the team it was recorded for,
 * unless the caller switches to today's teams. `/{org_id}/teams-usage/{team}`
 * opens one team's page.
 */
export function TeamsUsageScreen(props: ScreenProps) {
  const raw = usePath().split("/")[3];
  let teamId: string | null = null;
  try {
    teamId = raw ? decodeURIComponent(raw) : null;
  } catch {
    teamId = null;
  }
  return teamId ? <TeamUsageScreen key={teamId} {...props} teamId={teamId} /> : <TeamsUsageList {...props} />;
}

const PAGE = 50;

function TeamsUsageList({ api, org }: ScreenProps) {
  const [days, setDays] = useState<Range>(30);
  const [attribution, setAttribution] = useState<Attribution>(() => attributionOf(window.location.search));
  const [list, setList] = useState<{ key: string; head: TeamUsageList; rows: TeamUsageRow[] } | null>(null);
  const [error, setError] = useState<{ key: string; value: unknown } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const seq = useRef(0);
  const range = useMemo(() => rangeOf(days, Date.now()), [days]);
  const admin = runsOrg(org);
  const key = JSON.stringify({ org: org.id, ...range, attribution });

  useEffect(() => {
    seq.current += 1;
    let live = true;
    api.telemetryTeamUsage(org.id, { ...range, attribution, limit: PAGE }).then(
      (head) => {
        if (!live) return;
        setList({ key, head, rows: head.teams });
        setError(null);
      },
      (failure: unknown) => live && setError({ key, value: failure }),
    );
    return () => {
      live = false;
    };
  }, [api, org.id, range, attribution, key]);

  const choose = (next: Attribution) => {
    setAttribution(next);
    rememberAttribution(next);
  };

  const whose = runsUsage(org) ? "Every team's" : "Your teams'";
  const shown = list;
  const stale = shown !== null && shown.key !== key;
  const activeError = error?.key === key ? error.value : null;
  const more = async () => {
    const cursor = shown?.head.next_cursor;
    if (!shown || stale || !cursor || busy !== null) return;
    const at = seq.current;
    setBusy(key);
    try {
      const page = await api.telemetryTeamUsage(org.id, { ...range, attribution, limit: PAGE, cursor });
      if (seq.current !== at) return;
      setList({ key: shown.key, head: page, rows: [...shown.rows, ...page.teams] });
    } catch (failure) {
      if (seq.current === at) setError({ key, value: failure });
    } finally {
      if (seq.current === at) setBusy(null);
    }
  };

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
    <section aria-labelledby="teams-usage-title" className="flex flex-col gap-4">
      <Heading
        id="teams-usage-title"
        title="Team usage"
        description={
          attribution === "current"
            ? `${whose} agent work counted by who is in it today, for planning a reorg.`
            : `${whose} agent work, people, spend and plan pressure, counted for the team each person was in at the time.`
        }
        action={filters}
      />
      <Notice error={activeError} />
      {shown === null ? (
        activeError ? null : (
          <SkeletonRegion label="Team usage">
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
            <p className="text-ui text-muted-foreground">
              {runsUsage(org) ? "No teams yet. " : "You are in no team yet."}
              {admin ? <AppLink href={`/${org.id}/teams`}>Create a team</AppLink> : null}
            </p>
          ) : (
            <div className={cn(stale && "opacity-60")} aria-busy={stale}>
              <TeamTable label="Team usage" orgId={org.id} rows={shown.rows} attribution={shown.head.attribution} organization={shown.head.organization} />
            </div>
          )}
          <div className="flex flex-wrap items-center gap-3 text-meta text-muted-foreground">
            <span>
              Showing {formatCount(shown.rows.length)} of {formatCount(shown.head.total)} teams. {PERSON_COUNTS_NOTE}
              {admin ? " Seats count today's members." : ""}
            </span>
            {shown.head.next_cursor ? (
              <Button
                variant="outline"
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
