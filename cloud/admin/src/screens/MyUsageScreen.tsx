import { type ReactNode, useEffect, useMemo, useState } from "react";
import { SkeletonRegion, SkeletonRows } from "@/components/ui/skeleton";
import { ApiError, type TeamUsage, type TelemetryAccess, type UsageTotals } from "../api";
import type { ScreenProps } from "../Console";
import { Heading, Notice } from "../ui";
import { formatCost, formatTokens, type Range, rangeOf, tokenTotal } from "../usage";
import { PersonUsageView } from "./PersonUsageScreen";
import { DeleteAgentData } from "./DeleteAgentData";
import { SeatRequests } from "./SeatRequests";

export { formatAccount, formatCost, formatTokens, NOT_MEASURED, tokenTotal } from "../usage";

interface TotalsState {
  teams: TeamUsage[];
  org: UsageTotals | null;
}

async function loadTotals(api: ScreenProps["api"], orgId: string, access: TelemetryAccess, range: { from: string; to: string }): Promise<TotalsState> {
  const [teams, org] = await Promise.all([
    access.totals === "own" && access.scope === "self" ? Promise.resolve({ teams: [] }) : api.telemetryTeams(orgId, range),
    access.totals === "org_totals" && typeof access.scope !== "object" ? api.telemetryOverview(orgId, range) : Promise.resolve(null),
  ]);
  return { teams: teams.teams, org: org?.totals ?? null };
}

function Figure({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-card border border-border px-4 py-3">
      <dt className="text-meta text-muted-foreground">{label}</dt>
      <dd className="mt-1 text-ui font-semibold tabular-nums">{value}</dd>
    </div>
  );
}

function TotalsFigures({ totals, label }: { totals: UsageTotals; label: string }) {
  return (
    <dl aria-label={label} className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
      <Figure label="Sessions" value={totals.sessions.toLocaleString("en-US")} />
      <Figure label="Turns" value={totals.turns.toLocaleString("en-US")} />
      <Figure label="Tokens" value={formatTokens(tokenTotal(totals))} />
      <Figure label="Estimated cost (API-equivalent)" value={formatCost(totals.cost.estimated_microusd)} />
      <Figure label="Reported cost" value={formatCost(totals.cost.reported_microusd)} />
    </dl>
  );
}

function TeamTable({ rows }: { rows: TeamUsage[] }) {
  return (
    <div className="overflow-x-auto rounded-card border border-border">
      <table aria-label="Team totals" className="w-full text-left text-ui">
        <thead className="border-b border-border text-meta text-muted-foreground">
          <tr>
            {["Team", "Sessions", "Turns", "Tokens", "Estimated cost", "Reported cost"].map((heading) => (
              <th key={heading} scope="col" className="px-4 py-2 font-medium">
                {heading}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-border">
          {rows.map((row) => (
            <tr key={row.team_id}>
              <td className="px-4 py-2">{row.name ?? row.team_id}</td>
              <td className="px-4 py-2 tabular-nums">{row.sessions.toLocaleString("en-US")}</td>
              <td className="px-4 py-2 tabular-nums">{row.turns.toLocaleString("en-US")}</td>
              <td className="px-4 py-2 tabular-nums">{formatTokens(tokenTotal(row))}</td>
              <td className="px-4 py-2 tabular-nums">{formatCost(row.cost.estimated_microusd)}</td>
              <td className="px-4 py-2 tabular-nums">{formatCost(row.cost.reported_microusd)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Section({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section aria-labelledby={id} className="flex flex-col gap-3">
      <h2 id={id} className="text-ui font-semibold">
        {title}
      </h2>
      {children}
    </section>
  );
}

/**
 * The signed-in person's own agent usage in this organization: always theirs
 * to see, whatever their role. It is the person page (#1430) for themself,
 * which names and links to no one else. Team and organization totals join it
 * as the organization's policy allows.
 */
export function MyUsageScreen({ api, org, selfId }: ScreenProps) {
  const [days, setDays] = useState<Range>(30);
  const range = useMemo(() => rangeOf(days, Date.now()), [days]);
  const [accessState, setAccessState] = useState<{ orgId: string; value: TelemetryAccess | null; error: unknown } | null>(null);
  const [totalsState, setTotalsState] = useState<{ orgId: string; value: TotalsState; error: unknown } | null>(null);
  const [version, setVersion] = useState(0);
  // Whether the policy lets them delete their own data; an org owner always may.
  const [selfDelete, setSelfDelete] = useState<{ orgId: string; on: boolean } | null>(null);

  useEffect(() => {
    let live = true;
    api.telemetryAccess(org.id).then(
      (value) => live && setAccessState({ orgId: org.id, value, error: null }),
      (failure: unknown) => {
        if (!live) return;
        if (failure instanceof ApiError && failure.status === 404) setAccessState({ orgId: org.id, value: null, error: null });
        else setAccessState({ orgId: org.id, value: null, error: failure });
      },
    );
    return () => {
      live = false;
    };
  }, [api, org.id]);

  const currentAccess = accessState?.orgId === org.id ? accessState : null;
  const access = currentAccess?.value ?? null;
  useEffect(() => {
    if (!access) return;
    let live = true;
    loadTotals(api, org.id, access, range).then(
      (value) => live && setTotalsState({ orgId: org.id, value, error: null }),
      (failure: unknown) => live && setTotalsState({ orgId: org.id, value: { teams: [], org: null }, error: failure }),
    );
    return () => {
      live = false;
    };
  }, [api, org.id, access, range, version]);

  const owner = org.role === "org_owner";
  useEffect(() => {
    if (!access || owner) return;
    let live = true;
    api.policy(org.id).then(
      (policy) => live && setSelfDelete({ orgId: org.id, on: policy.telemetry_self_delete }),
      () => live && setSelfDelete({ orgId: org.id, on: false }),
    );
    return () => {
      live = false;
    };
  }, [api, org.id, access, owner]);

  const totals = totalsState?.orgId === org.id ? totalsState : null;
  const heading = <Heading id="my-usage" title="My usage" description="Your agent work in this organization." />;
  if (currentAccess?.error) {
    return (
      <section aria-labelledby="my-usage">
        {heading}
        <Notice error={currentAccess.error} />
      </section>
    );
  }
  if (!currentAccess) {
    return (
      <section aria-labelledby="my-usage">
        {heading}
        <SkeletonRegion label="Reading your usage">
          <SkeletonRows rows={3} />
        </SkeletonRegion>
      </section>
    );
  }
  if (!access) {
    return (
      <section aria-labelledby="my-usage">
        {heading}
        <p className="text-ui text-muted-foreground">{org.name} does not record your agent work.</p>
        <div className="mt-8">
          <SeatRequests api={api} orgId={org.id} />
        </div>
      </section>
    );
  }
  const loaded = totals?.value ?? { teams: [], org: null };
  return (
    <div className="flex flex-col gap-8">
      <PersonUsageView
        api={api}
        org={org}
        personId={selfId}
        days={days}
        onDaysChange={setDays}
        title={() => "My usage"}
        description={() => `Your agent work in ${org.name}.`}
        nothingYet={`Nothing reported yet. Bridge sends your agent work here once ${org.name} records it and you use an agent.`}
        version={version}
        own
      />
      <Notice error={totals?.error ?? null} />
      {loaded.teams.length > 0 ? (
        <Section id="my-usage-teams" title="Team totals">
          <TeamTable rows={loaded.teams} />
        </Section>
      ) : null}
      {loaded.org ? (
        <Section id="my-usage-org" title={`${org.name} totals`}>
          <TotalsFigures totals={loaded.org} label={`${org.name} totals`} />
        </Section>
      ) : null}
      {/* Read again after a delete: their seats now carry the deleted person's id. */}
      <SeatRequests key={version} api={api} orgId={org.id} />
      {owner || (selfDelete?.orgId === org.id && selfDelete.on) ? (
        <DeleteAgentData api={api} orgId={org.id} personId={selfId} own owner={owner} name="" onDeleted={() => setVersion((value) => value + 1)} />
      ) : null}
    </div>
  );
}
