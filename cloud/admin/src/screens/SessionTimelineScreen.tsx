import { type ReactNode, useEffect, useMemo, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { pendingClass, SkeletonRegion, SkeletonRows } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import type { SessionListRow, TimelineEvent, TimelinePage } from "../api";
import type { ScreenProps } from "../Console";
import { durationLabel, startedLabel } from "../sessions";
import { levelName } from "../telemetry";
import { OUTSIDE_LABEL } from "../ledgers";
import { AppLink, Heading, Notice } from "../ui";
import { formatCost, formatCount, formatDuration, formatTokens, harnessName, NOT_MEASURED } from "../usage";

/**
 * One session as a timeline (#1432): events in time order, grouped by turn.
 * What it holds follows the organization's level; prompt and reply text stays
 * collapsed until someone asks for it, and each "Show text" is one request,
 * so one row in the audit log.
 */
export function SessionTimelineScreen({
  api,
  org,
  selfId,
  sessionId,
  personId,
}: ScreenProps & { sessionId: string; personId: string | null }) {
  const [session, setSession] = useState<SessionListRow | null>(null);
  const [page, setPage] = useState<{ head: TimelinePage; events: TimelineEvent[] } | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const admin = org.role === "org_owner" || org.role === "org_admin";

  useEffect(() => {
    let live = true;
    Promise.all([api.telemetrySession(org.id, sessionId, personId), api.telemetrySessionEvents(org.id, sessionId, { person_id: personId })]).then(
      ([opened, head]) => {
        if (!live) return;
        setSession(opened.session);
        setPage({ head, events: head.events });
      },
      (failure: unknown) => live && setError(failure),
    );
    return () => {
      live = false;
    };
  }, [api, org.id, sessionId, personId]);

  const more = async () => {
    const cursor = page?.head.next_cursor;
    if (!page || !cursor || busy) return;
    setBusy(true);
    try {
      const next = await api.telemetrySessionEvents(org.id, sessionId, { person_id: personId, cursor });
      setPage({ head: next, events: [...page.events, ...next.events] });
      setError(null);
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(false);
    }
  };

  const back = <AppLink href={`/${org.id}/sessions`}>All sessions</AppLink>;
  if (!session || !page) {
    return (
      <section aria-labelledby="session-title" className="flex flex-col gap-4">
        <Heading id="session-title" title="Session" description="One agent session, turn by turn." action={back} />
        <Notice error={error} />
        {error ? null : (
          <SkeletonRegion label="Reading the session">
            <SkeletonRows rows={6} />
          </SkeletonRegion>
        )}
      </section>
    );
  }

  const who = session.person_id === selfId ? "You" : session.name || session.email || session.person_id;
  const level = page.head.level;
  return (
    <section aria-labelledby="session-title" className="flex flex-col gap-4">
      <Heading
        id="session-title"
        title={`${harnessName(session.harness)} session`}
        description={`${who}, ${session.repo ?? "no repository"}, started ${startedLabel(session.started_at)}.${
          session.outside ? ` ${OUTSIDE_LABEL}: read from its transcript.` : ""
        }`}
        action={back}
      />
      <dl aria-label="Session figures" className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
        <Figure label="Turns" value={formatCount(session.turns)} />
        <Figure label="Tokens" value={formatTokens(session.tokens_total)} />
        <Figure label="Estimated cost" value={formatCost(session.estimated_microusd)} />
        <Figure label="Duration" value={durationLabel(session.duration_ms)} />
        <Figure label="Tool calls" value={`${formatCount(session.tool_calls)}${session.tool_failures > 0 ? ` (${formatCount(session.tool_failures)} failed)` : ""}`} />
        <Figure label="Denied" value={formatCount(session.denials)} />
      </dl>
      <LevelNote level={level} content={page.head.content} orgId={org.id} admin={admin} />
      <Notice error={error} />
      <Timeline
        events={page.events}
        read={(eventId) => api.telemetryText(org.id, sessionId, eventId, session.person_id)}
      />
      {page.head.next_cursor ? (
        <div>
          <Button variant="outline" className={pendingClass(busy) || undefined} disabled={busy} onClick={() => void more()}>
            Load more events
          </Button>
        </div>
      ) : null}
    </section>
  );
}

function Figure({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex flex-col gap-1 rounded-card border border-border px-3 py-2">
      <dt className="text-meta text-muted-foreground">{label}</dt>
      <dd className={cn("text-ui font-medium tabular-nums", value === NOT_MEASURED && "font-normal text-muted-foreground")}>{value}</dd>
    </div>
  );
}

/** What this view leaves out at the organization's level, or that reading text is recorded. */
function LevelNote({ level, content, orgId, admin }: { level: number; content: boolean; orgId: string; admin: boolean }) {
  let words: string;
  if (level < 2) words = `This organization records ${levelName(level)}: turns and usage only. Tools, approvals and prompts are not recorded at this level.`;
  else if (level < 3) words = `This organization records ${levelName(level)}: tools, approvals, pull requests and failed turns, but not prompts.`;
  else if (!content) words = "Prompts and replies are shown only to people the policy lets read them.";
  else words = `Text is hidden until you open it. Opening text is recorded in the audit log${level < 4 ? "; replies and tool output are not recorded at Prompts" : ""}.`;
  return (
    <p className="text-ui text-muted-foreground">
      {words} {admin && level < 3 ? <AppLink href={`/${orgId}/policy`}>Change it in Policy</AppLink> : null}
    </p>
  );
}

interface Group {
  /** The turn's id, or null for an event outside any turn. */
  turn: string | null;
  events: TimelineEvent[];
}

/** Events grouped by turn, in the order each turn first appears; a turn split across pages stays one group. */
export function groupByTurn(events: TimelineEvent[]): Group[] {
  const groups: Group[] = [];
  const byTurn = new Map<string, Group>();
  for (const event of events) {
    if (event.turn_id === undefined) {
      groups.push({ turn: null, events: [event] });
      continue;
    }
    const held = byTurn.get(event.turn_id);
    if (held) {
      held.events.push(event);
      continue;
    }
    const group = { turn: event.turn_id, events: [event] };
    byTurn.set(event.turn_id, group);
    groups.push(group);
  }
  return groups;
}

const time = (iso: string) => `${iso.slice(11, 19)}`;

/** A turn's cost, named by how it is paid: billed for an API key, API-equivalent for a subscription. */
export function costLabel(usage: TimelineEvent[]): string {
  let value: number | null = null;
  const modes = new Set<string>();
  for (const event of usage) {
    const cost = event.cost?.reported_microusd ?? event.cost?.estimated_microusd;
    if (cost !== undefined) value = (value ?? 0) + cost;
    modes.add(event.billing_mode ?? "unknown");
  }
  if (value === null) return "Cost not measured";
  const [only] = modes;
  const name = modes.size === 1 && only === "api_key" ? "Billed" : modes.size === 1 && only === "subscription" ? "API-equivalent" : "Estimated";
  return `${name} ${formatCost(value)}`;
}

function turnTokens(usage: TimelineEvent[]): number | null {
  let total: number | null = null;
  for (const event of usage) {
    for (const value of Object.values(event.tokens ?? {})) total = (total ?? 0) + value;
  }
  return total;
}

function Timeline({ events, read }: { events: TimelineEvent[]; read: (eventId: string) => Promise<{ text: string }> }) {
  const groups = useMemo(() => groupByTurn(events), [events]);
  if (events.length === 0) return <p className="text-ui text-muted-foreground">Nothing in this session is recorded at this level.</p>;
  let turnNumber = 0;
  return (
    <ol aria-label="Timeline" className="flex flex-col gap-3">
      {groups.map((group) => {
        if (group.turn === null) {
          const [only] = group.events;
          return only ? (
            <li key={only.event_id} className="px-1">
              <EventRow event={only} read={read} />
            </li>
          ) : null;
        }
        turnNumber += 1;
        const usage = group.events.filter((event) => event.kind === "turn.usage");
        const first = group.events[0]?.at ?? "";
        const last = group.events.at(-1)?.at ?? first;
        const model = usage.find((event) => event.model)?.model;
        const rest = group.events.filter((event) => event.kind !== "turn.usage");
        return (
          <li key={group.turn} className="rounded-card border border-border">
            <section aria-label={`Turn ${turnNumber}`} className="flex flex-col">
              <header className={cn("flex flex-wrap items-baseline gap-x-4 gap-y-1 px-3 py-2 text-meta text-muted-foreground", rest.length > 0 && "border-b border-border")}>
                <h2 className="text-ui font-medium text-foreground">Turn {turnNumber}</h2>
                <span>{model ?? (usage.length > 0 ? "Model not reported" : "No usage reported")}</span>
                <span className="tabular-nums">{formatTokens(turnTokens(usage))} tokens</span>
                <span className="tabular-nums">{costLabel(usage)}</span>
                {/* The span of what this viewer may see; one visible event has no span to show. */}
                {group.events.length > 1 ? <span className="tabular-nums">{formatDuration(Date.parse(last) - Date.parse(first))}</span> : null}
              </header>
              {rest.length > 0 ? (
                <ol className="flex flex-col divide-y divide-border">
                  {rest.map((event) => (
                    <li key={event.event_id} className="px-3 py-2">
                      <EventRow event={event} read={read} />
                    </li>
                  ))}
                </ol>
              ) : null}
            </section>
          </li>
        );
      })}
    </ol>
  );
}

const TEXT_KINDS: Partial<Record<TimelineEvent["kind"], string>> = { prompt: "Prompt", reply: "Reply", "tool.io": "Tool output" };

/** Why a turn failed, in words; the reasons are the API's `FAILURE_REASONS`. */
export const FAILURES: Record<string, string> = {
  usage_limit: "Plan limit reached",
  rate_limit: "Too many requests at once",
  auth: "Sign-in stopped working",
  capacity: "The provider was overloaded",
  server_error: "Error at the provider",
  connection: "Connection lost",
  context_full: "The conversation grew too long",
  output_limit: "The answer grew too long",
  model_unavailable: "Model not available",
  safety_block: "Blocked by the provider's safety rules",
  harness_denial: "Refused by the agent",
  unknown: "Reason not known",
};

const DECISIONS: Record<string, string> = { allow: "Allowed", deny: "Denied", auto: "Allowed automatically" };

function EventRow({ event, read }: { event: TimelineEvent; read: (eventId: string) => Promise<{ text: string }> }) {
  const at = <span className="w-16 shrink-0 text-meta text-muted-foreground tabular-nums">{time(event.at)}</span>;
  const textKind = TEXT_KINDS[event.kind];
  if (textKind) return <TextRow event={event} label={textKind} at={at} read={read} />;
  return (
    <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-ui">
      {at}
      <EventBody event={event} />
    </div>
  );
}

function EventBody({ event }: { event: TimelineEvent }) {
  switch (event.kind) {
    case "session.started":
      return <span className="text-muted-foreground">Session started</span>;
    case "session.ended":
      return <span className="text-muted-foreground">Session ended</span>;
    case "turn.usage":
      return <span className="text-muted-foreground">Model call outside a turn</span>;
    case "tool.completed": {
      const tool = event.tool ?? {};
      const outcome = tool.success === undefined ? "Outcome not reported" : tool.success ? "Succeeded" : "Failed";
      return (
        <>
          <span className="font-medium">{tool.name ?? "Unnamed tool"}</span>
          {tool.kind ? <Badge variant="muted">{tool.kind === "mcp" ? "MCP" : tool.kind}</Badge> : null}
          {tool.mcp_server ? <span className="text-muted-foreground">{tool.mcp_server}</span> : null}
          <span className={cn(tool.success === false ? "text-destructive" : "text-muted-foreground")}>{outcome}</span>
          {tool.duration_ms === undefined ? null : <span className="text-muted-foreground tabular-nums">{formatDuration(tool.duration_ms)}</span>}
          {tool.error_class ? <span className="font-mono text-meta text-muted-foreground">{tool.error_class}</span> : null}
        </>
      );
    }
    case "approval.decided": {
      const decision = event.approval?.decision;
      return (
        <>
          <span className="font-medium">Approval</span>
          <span className={cn(decision === "deny" ? "text-destructive" : "text-muted-foreground")}>
            {decision ? DECISIONS[decision] : "Decision not reported"}
          </span>
          {event.approval?.tool ? <span className="text-muted-foreground">{event.approval.tool}</span> : null}
        </>
      );
    }
    case "pr.linked": {
      const pr = event.pr ?? {};
      return (
        <>
          <span className="font-medium">Pull request</span>
          <span className="text-muted-foreground">
            {pr.repo ?? "Unknown repository"}
            {pr.number === undefined ? "" : `#${pr.number}`}
            {pr.state ? `, ${pr.state}` : ""}
          </span>
        </>
      );
    }
    case "turn.failed":
      return (
        <>
          <span className="font-medium text-destructive">Turn failed</span>
          <span className="text-muted-foreground">{FAILURES[event.failure?.reason ?? ""] ?? "Reason not known"}</span>
        </>
      );
    default:
      return <span className="text-muted-foreground">{event.kind}</span>;
  }
}

/** A prompt, reply or tool output: collapsed, and read only when asked, one request per read. */
function TextRow({
  event,
  label,
  at,
  read,
}: {
  event: TimelineEvent;
  label: string;
  at: ReactNode;
  read: (eventId: string) => Promise<{ text: string }>;
}) {
  const [text, setText] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const panel = `text-${event.event_id}`;

  const toggle = async () => {
    if (open) {
      setOpen(false);
      return;
    }
    if (text !== null) {
      setOpen(true);
      return;
    }
    setBusy(true);
    try {
      setText((await read(event.event_id)).text);
      setOpen(true);
      setError(null);
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-ui">
        {at}
        <span className="font-medium">{label}</span>
        {event.has_text ? (
          <Button
            variant="ghost"
           
            aria-expanded={open}
            aria-controls={open ? panel : undefined}
            className={pendingClass(busy) || undefined}
            disabled={busy}
            onClick={() => void toggle()}
          >
            {open ? "Hide text" : "Show text"}
          </Button>
        ) : (
          <span className="text-muted-foreground">No text</span>
        )}
      </div>
      <Notice error={error} />
      {open && text !== null ? (
        <pre id={panel} className="max-h-96 overflow-auto rounded-card border border-border bg-muted/40 p-3 font-mono text-meta whitespace-pre-wrap">
          {text}
        </pre>
      ) : null}
    </div>
  );
}
