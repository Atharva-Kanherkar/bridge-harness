import { useCallback, useEffect, useRef, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Segmented } from "@/components/ui/segmented";
import { pendingClass, SkeletonRegion, SkeletonRows } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import { type Api, ApiError, type Finding, type FindingList } from "./api";
import type { OrgView } from "./Console";
import { FindingSettingsDialog } from "./FindingSettingsDialog";
import { agoLabel, RULE_LABELS } from "./findings";
import { draftPlaybook } from "./playbookDraft";
import { personHref, Section } from "./rollups";
import { navigate } from "./router";
import { TRACK } from "./screens/OverviewScreen";
import { sessionHref } from "./sessions";
import { levelName } from "./telemetry";
import { AppLink, Notice } from "./ui";
import { formatCost } from "./usage";

/**
 * "Needs attention" (#1439): what stops people or costs more than usual, the
 * worst first, each with what happened and what to do. The API finds them and
 * writes the words; this only lists them, links to where they are fixed, and
 * lets an admin acknowledge one.
 */

const SHOWN = 5;

const SEVERITY: Record<Finding["severity"], { label: string; variant: "error" | "outline" | "muted" }> = {
  high: { label: "High", variant: "error" },
  medium: { label: "Medium", variant: "outline" },
  low: { label: "Low", variant: "muted" },
};

const STATUS_PAGES: Record<string, string> = {
  claude: "https://status.claude.com",
  codex: "https://status.openai.com",
};

const LINK = "underline underline-offset-2";

function stateLabel(finding: Finding, now: number): string {
  if (finding.status === "resolved") return `Over, last seen ${agoLabel(finding.last_seen, now)}`;
  if (finding.status === "acknowledged" && finding.acknowledged) {
    return `Acknowledged${finding.acknowledged.name ? ` by ${finding.acknowledged.name}` : ""} ${agoLabel(finding.acknowledged.at, now)}`;
  }
  return `First seen ${agoLabel(finding.first_seen, now)}`;
}

/** Where a finding is looked into or fixed. `linkPerson` is off where the page is already theirs. */
function Links({ org, finding, linkPerson, admin }: { org: OrgView; finding: Finding; linkPerson: boolean; admin: boolean }) {
  const person = finding.person;
  const links: { key: string; label: string; href: string; outside?: boolean }[] = [];
  if (person && linkPerson) links.push({ key: "person", label: `Open ${person.name ?? "their page"}`, href: personHref(org.id, person.person_id) });
  if (person && finding.rule === "login_expired" && finding.evidence.session_id) {
    links.push({ key: "session", label: "Failed session", href: sessionHref(org.id, finding.evidence.session_id, person.person_id) });
  }
  if (person && finding.rule === "spend_jump") {
    for (const session of finding.evidence.sessions) {
      links.push({ key: session.session_id, label: `Session at ${formatCost(session.microusd)}`, href: sessionHref(org.id, session.session_id, person.person_id) });
    }
  }
  if (finding.rule === "limit_days" && admin) links.push({ key: "seats", label: "Seats", href: `/${org.id}/seats` });
  const status = finding.rule === "provider_down" ? STATUS_PAGES[finding.harness ?? ""] : undefined;
  if (status) links.push({ key: "status", label: "Status page", href: status, outside: true });
  const runs = org.role === "org_owner" || org.role === "org_admin" || org.teamAdmin === true;
  if (links.length === 0 && !runs) return null;
  return (
    <span className="flex flex-wrap gap-x-4 gap-y-1">
      {runs ? (
        <button
          type="button"
          className={LINK}
          aria-label={`Draft a playbook: ${finding.title}`}
          onClick={() => {
            draftPlaybook({ reason: finding.title, metric: finding.tool ? { kind: "tool_failure_rate", tool: finding.tool } : null });
            navigate(`/${org.id}/playbooks`);
          }}
        >
          Draft a playbook
        </button>
      ) : null}
      {links.map((link) =>
        link.outside ? (
          <a key={link.key} href={link.href} target="_blank" rel="noreferrer" className={LINK}>
            {link.label}
          </a>
        ) : (
          <AppLink key={link.key} href={link.href} className={LINK}>
            {link.label}
          </AppLink>
        ),
      )}
    </span>
  );
}

function Row({
  org,
  finding,
  now,
  linkPerson,
  admin,
  busy,
  onAct,
}: {
  org: OrgView;
  finding: Finding;
  now: number;
  linkPerson: boolean;
  admin: boolean;
  busy: boolean;
  /** Left out where the reader may not acknowledge. */
  onAct?: (finding: Finding, status: "acknowledged" | "open") => void;
}) {
  const severity = SEVERITY[finding.severity];
  const over = finding.status === "resolved";
  return (
    <li data-finding={finding.finding_id} className="flex flex-wrap items-start gap-x-4 gap-y-2 py-3 first:pt-0 last:pb-0">
      <span className="flex h-5 w-16 shrink-0 items-center">
        <Badge variant={over ? "muted" : severity.variant}>{severity.label}</Badge>
      </span>
      <div className="flex min-w-0 flex-1 basis-80 flex-col gap-1 text-ui">
        <h3 className={cn("font-medium", over && "text-muted-foreground")}>{finding.title}</h3>
        <p className="text-muted-foreground">{finding.detail}</p>
        {over ? null : <p>{finding.fix}</p>}
        <span className="flex flex-wrap gap-x-4 gap-y-1 text-meta text-muted-foreground">
          <span>{stateLabel(finding, now)}</span>
          <Links org={org} finding={finding} linkPerson={linkPerson} admin={admin} />
        </span>
      </div>
      {onAct && !over ? (
        <Button
          variant="outline"
          disabled={busy}
          className={pendingClass(busy) || undefined}
          aria-label={`${finding.status === "open" ? "Acknowledge" : "Open again"}: ${finding.title}`}
          onClick={() => onAct(finding, finding.status === "open" ? "acknowledged" : "open")}
        >
          {finding.status === "open" ? "Acknowledge" : "Open again"}
        </Button>
      ) : null}
    </li>
  );
}

type View = "open" | "all";

/**
 * The list. With `personId` it is that person's alone and stays out of the
 * way: nothing is drawn until there is something. `own` is the reader's own
 * page, which never offers to acknowledge.
 */
export function FindingsPanel({ api, org, personId, own = false }: { api: Api; org: OrgView; personId?: string; own?: boolean }) {
  const admin = org.role === "org_owner" || org.role === "org_admin";
  const [view, setView] = useState<View>("open");
  const [loaded, setLoaded] = useState<{ key: string; list: FindingList; at: number } | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [everything, setEverything] = useState(false);
  const [undo, setUndo] = useState<Finding | null>(null);
  const [settings, setSettings] = useState(false);
  const [saved, setSaved] = useState<string | null>(null);
  const subject = `${org.id}:${personId ?? ""}`;
  const latest = useRef(0);

  const read = useCallback(async () => {
    const turn = ++latest.current;
    try {
      const list = await api.findings(org.id, { status: view, person: personId });
      if (latest.current !== turn) return;
      setLoaded({ key: subject, list, at: Date.now() });
      setError(null);
    } catch (failure) {
      // Nobody here to read about: the page around this one says it.
      if (latest.current === turn && !(failure instanceof ApiError && failure.status === 404)) setError(failure);
    }
  }, [api, org.id, personId, subject, view]);

  useEffect(() => {
    void read();
    return () => {
      latest.current += 1;
    };
  }, [read]);

  const act = async (finding: Finding, status: "acknowledged" | "open") => {
    if (busy) return;
    setBusy(finding.finding_id);
    setSaved(null);
    try {
      await api.setFindingStatus(org.id, finding.finding_id, status);
      setUndo(status === "acknowledged" ? finding : null);
      await read();
    } catch (failure) {
      // The list moved on under them: show it as it is now, and why.
      await read();
      setError(failure);
    } finally {
      setBusy(null);
    }
  };

  const current = loaded?.key === subject ? loaded : null;
  const list = current?.list ?? null;
  // Off records nothing, and the page around this one already says so.
  if (list?.level === 0) return null;
  const quiet = personId !== undefined;
  if (quiet && (list === null ? !error : list.findings.length === 0 && view === "open" && undo === null)) return null;

  const rows = list ? (everything ? list.findings : list.findings.slice(0, SHOWN)) : [];
  const mayAct = list?.may_acknowledge === true && !own;
  return (
    <Section
      title="Needs attention"
      action={
        mayAct ? (
          <div className="flex flex-wrap items-center gap-2">
            <Segmented<View>
              label="Which to show"
              className={TRACK}
              value={view}
              options={[
                { value: "open", label: "Open" },
                { value: "all", label: "All" },
              ]}
              onChange={setView}
            />
            {list?.may_configure && !quiet ? (
              <Button variant="outline" onClick={() => setSettings(true)}>
                Rules
              </Button>
            ) : null}
          </div>
        ) : null
      }
    >
      <Notice error={error} />
      <Notice error={saved} tone="success" />
      {undo ? (
        <p role="status" className="flex flex-wrap items-center gap-x-3 text-ui text-muted-foreground">
          Acknowledged: {undo.title}
          <Button variant="ghost" disabled={busy !== null} onClick={() => void act(undo, "open")}>
            Undo
          </Button>
        </p>
      ) : null}
      {list === null ? (
        error ? null : (
          <SkeletonRegion label="Reading what needs attention">
            <SkeletonRows rows={2} />
          </SkeletonRegion>
        )
      ) : rows.length === 0 ? (
        <p className="text-ui text-muted-foreground">
          {view === "all" ? "Nothing has needed attention in the last 90 days." : "Nothing needs attention."}{" "}
          {list.last_run ? `Checked ${agoLabel(list.last_run, current?.at ?? 0)}.` : "The first check runs within an hour of new agent work."}
        </p>
      ) : (
        <ul aria-label="Needs attention" className="flex flex-col divide-y divide-border">
          {rows.map((finding) => (
            <Row
              key={finding.finding_id}
              org={org}
              finding={finding}
              now={current?.at ?? 0}
              linkPerson={!quiet}
              admin={admin && !own}
              busy={busy === finding.finding_id}
              onAct={mayAct ? (item, status) => void act(item, status) : undefined}
            />
          ))}
        </ul>
      )}
      {list && list.findings.length > rows.length ? (
        <div>
          <Button variant="ghost" onClick={() => setEverything(true)}>
            Show all {list.findings.length}
          </Button>
        </div>
      ) : null}
      {list && list.needs_activity.length > 0 && !quiet ? (
        <p className="text-meta text-muted-foreground">
          This organization records {levelName(list.level)}. Not checked at this level:{" "}
          {list.needs_activity.map((rule) => RULE_LABELS[rule].toLowerCase().replace("mcp", "MCP")).join(", ")}.{" "}
          {admin ? (
            <AppLink href={`/${org.id}/policy`} className={LINK}>
              Choose Activity in Policy
            </AppLink>
          ) : null}
        </p>
      ) : null}
      {settings ? (
        <FindingSettingsDialog
          api={api}
          orgId={org.id}
          needsActivity={list?.needs_activity ?? []}
          onClose={() => setSettings(false)}
          onSaved={() => {
            setSettings(false);
            setSaved("Saved, and checked again by these rules.");
            void read();
          }}
        />
      ) : null}
    </Section>
  );
}
