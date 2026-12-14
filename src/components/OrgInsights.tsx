import { useEffect, useRef, useState } from "react";
import { Sparkles } from "lucide-react";
import { cn } from "@/lib/utils";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { SelectField } from "@/components/ui/select";
import { SkeletonRows } from "@/components/ui/skeleton";
import { bridgeApi } from "../api";
import { errorMessage, friendlyError } from "../errors";
import { openInSystemBrowser } from "../externalLinks";
import type { InsightLink } from "../insightLinks";
import type { CloudOwner, OrgInsight, OrgInsightScope, UsageListOrgInsightsResult, UsageRunOrgInsightResult } from "../protocol/generated/protocol";
import { harnessLabel } from "../utils";
import { CARD, TONE } from "./UsageInsights";

// Organization insights (#1437): a model on this Mac reads the figures Bridge
// Cloud computed for an organization, a team or one person, with people only
// as `Person N`, and writes a short report that the cloud checks and keeps.
// Org owners and admins pick the organization or a team; a team admin picks
// one of their teams; a person their organization manages sees their own.
// Anyone else sees nothing. Generating is always an explicit click.

export type InsightRequest = InsightLink & { nonce: number };

export interface OrgTarget {
  orgId: string;
  name: string;
  /** `admin` picks among scopes; `member` has only their own. */
  mode: "admin" | "member";
  scopes: { value: string; label: string }[];
}

const isOrgAdmin = (role: string) => role === "org_owner" || role === "org_admin";

/**
 * What this person may generate, per organization, from the owners they
 * belong to. `managedOrgId` is the organization that records their agent
 * work, where a plain member may still read and write their own insight.
 */
export function insightTargets(owners: readonly CloudOwner[], managedOrgId: string | null): OrgTarget[] {
  const targets: OrgTarget[] = [];
  for (const org of owners.filter(owner => owner.kind === "org" && owner.orgId)) {
    const orgId = org.orgId as string;
    const teams = owners.filter(owner => owner.kind === "team" && owner.orgId === orgId).sort((a, b) => a.name.localeCompare(b.name));
    const team = (owner: CloudOwner) => ({ value: `team:${owner.id}`, label: owner.name });
    // A team admin may use every team under theirs too, as Bridge Cloud reads a subtree.
    const parent = new Map(teams.map(owner => [owner.id, owner.parentOwnerId ?? null]));
    const administered = new Set(teams.filter(owner => owner.role === "team_admin").map(owner => owner.id));
    const underAdmin = (owner: CloudOwner) => {
      let at: string | null = owner.id;
      for (let hops = 0; at !== null && hops <= teams.length; hops += 1) {
        if (administered.has(at)) return true;
        at = parent.get(at) ?? null;
      }
      return false;
    };
    if (isOrgAdmin(org.role)) {
      targets.push({ orgId, name: org.name, mode: "admin", scopes: [{ value: "org", label: "Organization" }, ...teams.map(team)] });
    } else if (administered.size > 0) {
      targets.push({ orgId, name: org.name, mode: "admin", scopes: teams.filter(underAdmin).map(team) });
    } else if (orgId === managedOrgId) {
      targets.push({ orgId, name: org.name, mode: "member", scopes: [{ value: "person", label: "Me" }] });
    }
  }
  return targets;
}

/** The organization a managed person's My usage page is in, from its address. */
export function managedOrgOf(myUsageUrl: string | null): string | null {
  return myUsageUrl?.match(/\/(org_[A-Za-z0-9_-]+)\/me$/)?.[1] ?? null;
}

export function scopeOf(value: string): OrgInsightScope {
  if (value.startsWith("team:")) return { kind: "team", teamId: value.slice(5) };
  return value === "person" ? { kind: "person" } : { kind: "org" };
}

/**
 * `Person N` as the name the reader may see, else left as written. Read as
 * the check reads labels: any case, any spacing, leading zeros dropped.
 */
export function withNames(text: string, names: OrgInsight["names"]): string {
  return text.replace(/\bperson\s+(\d+)\b/gi, (label, digits: string) => names[`Person ${digits.replace(/^0+(?=\d)/, "")}`]?.name ?? label);
}

function OrgReport({ insight }: { insight: OrgInsight }) {
  const named = (text: string) => withNames(text, insight.names);
  const { report } = insight;
  return <article className="space-y-4" aria-label="Latest insight" data-insight={insight.insightId}>
    <div>
      <h3 className="font-display text-xl font-semibold tracking-tight text-foreground">{named(report.headline)}</h3>
      <p className="mt-2 max-w-3xl text-ui leading-relaxed text-muted-foreground">{named(report.summary)}</p>
    </div>
    {report.highlights.length > 0 && <ul className="grid gap-3 @2xl/usage:grid-cols-3" aria-label="Highlights">
      {report.highlights.map((item, index) => <li key={index} className={cn(CARD, "py-3")} data-tone={item.tone}>
        <div className="mb-1 flex items-center gap-1.5 text-caption text-muted-foreground"><span className={cn("size-1.5 rounded-full", TONE[item.tone].dot)} aria-hidden="true" />{TONE[item.tone].label}</div>
        <p className="text-ui font-medium text-foreground">{named(item.title)}</p>
        <p className="mt-1 text-caption leading-relaxed text-muted-foreground">{named(item.detail)}</p>
      </li>)}
    </ul>}
    <div className="grid gap-4 @3xl/usage:grid-cols-2">
      {report.risks.length > 0 && <div>
        <h4 className="mb-2 text-ui font-medium text-foreground">Risks</h4>
        <ul className="space-y-2" aria-label="Risks">
          {report.risks.map((item, index) => <li key={index} className="text-caption leading-relaxed"><span className="text-foreground">{named(item.title)}</span><span className="block text-muted-foreground">{named(item.detail)}</span></li>)}
        </ul>
      </div>}
      {report.recommendations.length > 0 && <div>
        <h4 className="mb-2 text-ui font-medium text-foreground">Try next</h4>
        <ol className="space-y-2.5" aria-label="Recommendations">
          {report.recommendations.map((item, index) => <li key={index} className="flex gap-3 text-caption leading-relaxed">
            <span className="shrink-0 font-mono tabular-nums text-muted-foreground">{String(index + 1).padStart(2, "0")}</span>
            <span><span className="text-ui text-foreground">{named(item.title)}</span><span className="block text-muted-foreground">{named(item.why)}</span><span className="block text-foreground">{named(item.action)}</span><span className="block text-muted-foreground">For {item.target === "org" ? "the organization" : named(item.target)}</span></span>
          </li>)}
        </ol>
      </div>}
    </div>
    <p className="text-caption text-muted-foreground">
      {insight.scopeName} · {insight.period.from} to {insight.period.to} · Written by {harnessLabel(insight.harness)} · <span className="font-mono">{insight.model}</span> for {insight.createdBy.name ?? "a former member"}. Every figure and person was checked against Bridge Cloud's figures.
    </p>
  </article>;
}

const OUTCOME_TITLE: Record<Exclude<UsageRunOrgInsightResult["status"], "ready">, string> = {
  failed: "The insight was not written",
  unavailable: "Insights can't run right now",
};

/** The organization and scope shown: the person's own pick under this link, else the link's when they may use it, else the first. */
export function pickScope(targets: readonly OrgTarget[], request: InsightRequest | undefined, picked: Picked | null): { orgId: string; scope: string } | null {
  if (targets.length === 0) return null;
  const allowed = (orgId: string, scope: string | undefined) => targets.find(item => item.orgId === orgId)?.scopes.some(item => item.value === scope) ?? false;
  if (picked && picked.nonce === request?.nonce && allowed(picked.orgId, picked.scope)) return { orgId: picked.orgId, scope: picked.scope };
  const target = targets.find(item => item.orgId === request?.orgId) ?? targets[0];
  const wanted = request?.orgId === target.orgId ? request.scope : undefined;
  return { orgId: target.orgId, scope: wanted !== undefined && allowed(target.orgId, wanted) ? wanted : target.scopes[0].value };
}

type Picked = { orgId: string; scope: string; nonce: number | undefined };
type Loaded = { key: string; list: UsageListOrgInsightsResult | null; error: string | null };

export function OrgInsights({ managedOrgId, request, onError }: { managedOrgId: string | null; request?: InsightRequest; onError: (message: string) => void }) {
  const [targets, setTargets] = useState<OrgTarget[] | null>(null);
  const [picked, setPicked] = useState<Picked | null>(null);
  // Each read and run is kept with the selection it was for, so switching never shows another scope's answer.
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [outcome, setOutcome] = useState<{ key: string; result: UsageRunOrgInsightResult } | null>(null);
  // The selection a run is writing for, so switching scope never shows it under another.
  const [running, setRunning] = useState<string | null>(null);
  const panel = useRef<HTMLElement>(null);

  useEffect(() => {
    let cancelled = false;
    bridgeApi.listCloudOwners()
      .then(({ owners }) => { if (!cancelled) setTargets(insightTargets(owners, managedOrgId)); })
      .catch(() => { if (!cancelled) setTargets([]); });
    return () => { cancelled = true; };
  }, [managedOrgId]);

  const selection = targets ? pickScope(targets, request, picked) : null;
  const orgId = selection?.orgId ?? null;
  const scope = selection?.scope ?? "org";
  const key = `${orgId} ${scope}`;

  // A link brings the panel into view; it never starts a run.
  const linked = targets !== null && targets.length > 0 && request !== undefined;
  useEffect(() => {
    if (linked) panel.current?.scrollIntoView?.({ block: "start", behavior: "smooth" });
  }, [linked, request?.nonce]);

  useEffect(() => {
    if (!orgId) return;
    let cancelled = false;
    const reading = `${orgId} ${scope}`;
    bridgeApi.listOrgInsights({ orgId, scope: scopeOf(scope) })
      .then(next => { if (!cancelled) setLoaded({ key: reading, list: next, error: null }); })
      .catch(error => { if (!cancelled) setLoaded({ key: reading, list: null, error: friendlyError(error, "Couldn't read your organization's insights.") }); });
    return () => { cancelled = true; };
  }, [orgId, scope]);

  if (!targets || targets.length === 0 || !selection || !orgId) return null;
  const target = targets.find(item => item.orgId === orgId) ?? targets[0];
  const member = target.mode === "member";
  const current = loaded?.key === key ? loaded : null;
  const list = current?.list ?? null;
  const listError = current?.error ?? null;
  const shownOutcome = outcome?.key === key ? outcome.result : null;
  // A report just written shows even when the list failed or is still loading.
  const generated = shownOutcome?.status === "ready" ? (shownOutcome.insight ?? null) : null;
  const latest = generated ?? list?.insights[0] ?? null;
  const writing = running === key;
  const choose = (next: { orgId: string; scope: string }) => setPicked({ ...next, nonce: request?.nonce });

  const generate = async () => {
    if (running !== null) return;
    const asked = key;
    setRunning(asked);
    setOutcome(null);
    try {
      const result = await bridgeApi.runOrgInsight({ orgId, scope: scopeOf(scope) });
      setOutcome({ key: asked, result });
      const insight = result.insight;
      if (result.status === "ready" && insight) {
        // It replaces the report for the same scope and period, as Bridge Cloud does.
        const replaced = (item: OrgInsight) =>
          item.insightId === insight.insightId || (item.scope === insight.scope && item.period.from === insight.period.from && item.period.to === insight.period.to);
        setLoaded(was => was?.key === asked && was.list ? { ...was, list: { ...was.list, insights: [insight, ...was.list.insights.filter(item => !replaced(item))] } } : was);
      }
    } catch (error) {
      setOutcome({ key: asked, result: { status: "failed", detail: errorMessage(error) } });
      onError(friendlyError(error, "Couldn't write the insight."));
    } finally {
      setRunning(null);
    }
  };

  return <section ref={panel} className={cn(CARD, "mb-4 space-y-4")} aria-label={member ? "My insight" : "Organization insights"}>
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div className="min-w-0 max-w-2xl">
        <h2 className="font-display text-lg font-semibold text-foreground">{member ? "My insight" : "Organization insights"}</h2>
        <p className="mt-1 text-caption text-muted-foreground">{member
          ? `A model on this Mac reads what ${target.name} records of your agent work last week and writes a short report. Bridge Cloud keeps it only when every figure in it is one it computed.`
          : "A model on this Mac reads last week's agent usage, with people only as Person 1, Person 2, and writes a short report. Bridge Cloud keeps it only when every figure and person in it is in those figures."}</p>
      </div>
      <span className="inline-flex flex-wrap items-center gap-2">
        {targets.length > 1 && <SelectField label="Organization" size="sm" className="w-40" value={orgId} onChange={next => choose({ orgId: next, scope: targets.find(item => item.orgId === next)?.scopes[0]?.value ?? "org" })} options={targets.map(item => ({ value: item.orgId, label: item.name }))} />}
        {!member && target.scopes.length > 1 && <SelectField label="Scope" size="sm" className="w-44" value={scope} onChange={next => choose({ orgId, scope: next })} options={target.scopes} />}
        <Button variant="outline" size="sm" onClick={() => void generate()} disabled={running !== null || list?.level === 0} loading={writing}><Sparkles size={13} aria-hidden="true" />Generate now</Button>
        {list?.consoleUrl && <Button variant="quiet" size="sm" onClick={() => { void openInSystemBrowser(list.consoleUrl as string); }}>Open in console</Button>}
      </span>
    </div>
    {writing && <p role="status" aria-live="polite" className="text-caption text-muted-foreground">Writing the report: Bridge Cloud's figures, then one turn on your harness. This takes a minute or two.</p>}
    {shownOutcome && shownOutcome.status !== "ready" && <Alert variant={shownOutcome.status === "failed" ? "error" : "default"} data-outcome={shownOutcome.status}>
      <AlertDescription>{OUTCOME_TITLE[shownOutcome.status]}. {shownOutcome.detail ?? ""}</AlertDescription>
    </Alert>}
    {listError && <Alert variant="error"><AlertDescription>{listError}</AlertDescription></Alert>}
    {latest ? <OrgReport insight={latest} />
      : listError ? null
      : list === null ? <SkeletonRows label="Loading insights" rows={3} />
      : <p className="text-caption text-muted-foreground">{list.level === 0 ? "Agent telemetry is off for this organization, so there are no figures to report on." : "No report for this scope yet. Generate now writes one from last week's figures."}</p>}
  </section>;
}
