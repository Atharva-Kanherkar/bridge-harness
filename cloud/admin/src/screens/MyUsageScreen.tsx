import { type ReactNode, useEffect, useState } from "react";
import { SkeletonRegion, SkeletonRows } from "@/components/ui/skeleton";
import { ApiError, type PersonUsage, type PlanReading, type TeamUsage, type TelemetryAccess, type UsageTotals } from "../api";
import type { ScreenProps } from "../Console";
import { Heading, Notice } from "../ui";

/** "Not measured" for a sum nobody sent: never a made-up zero. */
export const NOT_MEASURED = "Not measured";

/** Every token field added up, or null when no field was reported. */
export function tokenTotal(totals: UsageTotals): number | null {
  const reported = Object.values(totals.tokens).filter((value): value is number => value !== null);
  return reported.length === 0 ? null : reported.reduce((sum, value) => sum + value, 0);
}

export function formatTokens(value: number | null): string {
  return value === null ? NOT_MEASURED : value.toLocaleString("en-US");
}

export function formatCost(microusd: number | null): string {
  if (microusd === null) return NOT_MEASURED;
  return `$${(microusd / 1_000_000).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function formatAccount(
  row: { harness: string | null; account_id?: string | null; account_label?: string | null; account_email?: string | null },
  labelUnattributed = false,
): string {
  const harness = row.harness ?? "Unknown harness";
  const slot = row.account_label ?? (row.account_id === "default" ? "Your own login" : row.account_id ?? null);
  const email = row.account_email ?? null;
  if (slot && email) return `${harness} · ${slot} (${email})`;
  if (slot) return `${harness} · ${slot}`;
  if (email) return `${harness} · ${email}`;
  return labelUnattributed ? `${harness} · Unattributed` : harness;
}

interface Loaded {
  /** Null when the organization records nothing of this person. */
  access: TelemetryAccess | null;
  usage: PersonUsage | null;
  teams: TeamUsage[];
  org: UsageTotals | null;
}

async function load(api: ScreenProps["api"], orgId: string, selfId: string): Promise<Loaded> {
  let access: TelemetryAccess;
  try {
    access = await api.telemetryAccess(orgId);
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return { access: null, usage: null, teams: [], org: null };
    throw error;
  }
  const [usage, teams, org] = await Promise.all([
    api.telemetryPerson(orgId, selfId),
    access.totals === "own" && access.scope === "self" ? Promise.resolve({ teams: [] }) : api.telemetryTeams(orgId),
    access.totals === "org_totals" && typeof access.scope !== "object" ? api.telemetryOverview(orgId) : Promise.resolve(null),
  ]);
  return { access, usage, teams: teams.teams, org: org?.totals ?? null };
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

function UsageTable<Row extends UsageTotals>({
  label,
  first,
  rows,
  keyOf,
  nameOf,
}: {
  label: string;
  first: string;
  rows: Row[];
  keyOf: (row: Row) => string;
  nameOf: (row: Row) => string;
}) {
  return (
    <div className="overflow-x-auto rounded-card border border-border">
      <table aria-label={label} className="w-full text-left text-ui">
        <thead className="border-b border-border text-meta text-muted-foreground">
          <tr>
            {[first, "Sessions", "Turns", "Tokens", "Estimated cost", "Reported cost"].map((heading) => (
              <th key={heading} scope="col" className="px-4 py-2 font-medium">
                {heading}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-border">
          {rows.map((row) => (
            <tr key={keyOf(row)}>
              <td className="px-4 py-2">{nameOf(row)}</td>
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

function PlanReadings({ readings }: { readings: PlanReading[] }) {
  return (
    <ul aria-label="Plan limits" className="flex flex-col gap-1 text-ui">
      {readings.map((reading) => (
        <li key={`${reading.harness ?? ""}\0${reading.account_id ?? ""}\0${reading.window}`}>
          {formatAccount(reading)}, {reading.window}:{" "}
          {reading.used_percent === null ? NOT_MEASURED : `${Math.round(reading.used_percent)}% used`}
          {reading.resets_at ? `, resets ${reading.resets_at.slice(0, 16).replace("T", " ")} UTC` : ""}
        </li>
      ))}
    </ul>
  );
}

function Section({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section aria-labelledby={id} className="mt-6 flex flex-col gap-3">
      <h2 id={id} className="text-ui font-semibold">
        {title}
      </h2>
      {children}
    </section>
  );
}

/**
 * The signed-in person's own agent usage in this organization, the last 30
 * days: always theirs to see, whatever their role. Team and organization
 * totals join it as the organization's policy allows.
 */
export function MyUsageScreen({ api, org, selfId }: ScreenProps) {
  const requestKey = `${org.id}:${selfId}`;
  const [state, setState] = useState<{ key: string; loaded: Loaded | null; error: unknown } | null>(null);

  useEffect(() => {
    let live = true;
    load(api, org.id, selfId).then(
      (answer) => live && setState({ key: requestKey, loaded: answer, error: null }),
      (failure: unknown) => live && setState({ key: requestKey, loaded: null, error: failure }),
    );
    return () => {
      live = false;
    };
  }, [api, org.id, selfId, requestKey]);

  const current = state?.key === requestKey ? state : null;
  const loaded = current?.loaded ?? null;
  const error = current?.error ?? null;

  const heading = <Heading id="my-usage" title="My usage" description="Your agent work in this organization, the last 30 days." />;
  if (error) {
    return (
      <section aria-labelledby="my-usage">
        {heading}
        <Notice error={error} />
      </section>
    );
  }
  if (!loaded) {
    return (
      <section aria-labelledby="my-usage">
        {heading}
        <SkeletonRegion label="Reading your usage">
          <SkeletonRows rows={3} />
        </SkeletonRegion>
      </section>
    );
  }
  const { access, usage, teams } = loaded;
  if (!access || !usage) {
    return (
      <section aria-labelledby="my-usage">
        {heading}
        <p className="text-ui text-muted-foreground">{org.name} does not record your agent work.</p>
      </section>
    );
  }
  const nothing = usage.totals.sessions === 0 && usage.totals.turns === 0 && usage.by_day.length === 0;
  return (
    <section aria-labelledby="my-usage">
      {heading}
      {nothing ? (
        <p className="text-ui text-muted-foreground">
          Nothing reported yet. Bridge sends your agent work here once {org.name} records it and you use an agent.
        </p>
      ) : (
        <>
          <TotalsFigures totals={usage.totals} label="Your totals" />
          {usage.by_harness.length > 0 ? (
            <Section id="my-usage-harness" title="By harness">
              <UsageTable
                label="By harness"
                first="Harness"
                rows={usage.by_harness}
                keyOf={(row) => row.harness ?? ""}
                nameOf={(row) => row.harness ?? "Unknown harness"}
              />
            </Section>
          ) : null}
          {usage.by_account?.some((row) => row.account_id !== null || row.account_label !== null || row.account_email !== null) ? (
            <Section id="my-usage-account" title="By account">
              <UsageTable
                label="By account"
                first="Account"
                rows={usage.by_account}
                keyOf={(row) => `${row.harness ?? ""}\0${row.account_id ?? ""}\0${row.account_email ?? ""}`}
                nameOf={(row) => formatAccount(row, true)}
              />
            </Section>
          ) : null}
          {usage.by_day.length > 0 ? (
            <Section id="my-usage-day" title="By day">
              <UsageTable label="By day" first="Day" rows={usage.by_day} keyOf={(row) => row.day} nameOf={(row) => row.day} />
            </Section>
          ) : null}
          {usage.quota.length > 0 ? (
            <Section id="my-usage-plan" title="Plan limits">
              <PlanReadings readings={usage.quota} />
            </Section>
          ) : null}
        </>
      )}
      {teams.length > 0 ? (
        <Section id="my-usage-teams" title="Team totals">
          <UsageTable label="Team totals" first="Team" rows={teams} keyOf={(row) => row.team_id} nameOf={(row) => row.name ?? row.team_id} />
        </Section>
      ) : null}
      {loaded.org ? (
        <Section id="my-usage-org" title={`${org.name} totals`}>
          <TotalsFigures totals={loaded.org} label={`${org.name} totals`} />
        </Section>
      ) : null}
    </section>
  );
}
