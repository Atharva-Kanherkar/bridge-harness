import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { SelectField } from "@/components/ui/select";
import { pendingClass, SkeletonRegion, SkeletonRows } from "@/components/ui/skeleton";
import type { Api, BudgetChannel, BudgetChannelInput, BudgetList, Insight, InsightList, InsightSettingsView, InsightTone } from "../api";
import type { ScreenProps } from "../Console";
import { Section } from "../rollups";
import { AppLink, Heading, Notice } from "../ui";
import { channelText, SecretsDialog } from "./BudgetsScreen";

/**
 * Insights (#1437): a model on an admin's own Bridge reads a scope's usage
 * figures, with people only as `Person N`, and writes a short report that
 * Bridge Cloud checks against those figures before keeping it. Here an admin
 * reads them by period, and an org owner or admin picks where the weekly org
 * digest goes. Names replace labels only for people the reader may see.
 */

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MAX_CHANNELS = 5;
const MAX_EMAIL_PEOPLE = 10;
const ALL = "all";

const dayParts = (day: string) => ({ year: day.slice(0, 4), month: MONTHS[Number(day.slice(5, 7)) - 1] ?? "", date: String(Number(day.slice(8, 10))) });

/** "Dec 7 to Dec 13, 2026", or across years "Dec 28, 2026 to Jan 3, 2027". */
export function periodText(period: { from: string; to: string }): string {
  const from = dayParts(period.from);
  const to = dayParts(period.to);
  if (period.from === period.to) return `${to.month} ${to.date}, ${to.year}`;
  return from.year === to.year ? `${from.month} ${from.date} to ${to.month} ${to.date}, ${to.year}` : `${from.month} ${from.date}, ${from.year} to ${to.month} ${to.date}, ${to.year}`;
}

/**
 * `Person N` as the name the reader may see, else left as written. Read as
 * the check reads labels: any case, any spacing, leading zeros dropped.
 */
export function withNames(text: string, names: Insight["names"]): string {
  return text.replace(/\bperson\s+(\d+)\b/gi, (label, digits: string) => names[`Person ${digits.replace(/^0+(?=\d)/, "")}`]?.name ?? label);
}

/** Reports grouped by period in first-seen order, one group per period however the list interleaves them. */
export function groupByPeriod(insights: readonly Insight[]): { key: string; period: Insight["period"]; insights: Insight[] }[] {
  const groups = new Map<string, { key: string; period: Insight["period"]; insights: Insight[] }>();
  for (const insight of insights) {
    const key = `${insight.period.from}..${insight.period.to}`;
    const group = groups.get(key);
    if (group) group.insights.push(insight);
    else groups.set(key, { key, period: insight.period, insights: [insight] });
  }
  return [...groups.values()];
}

const KIND_LABEL = (scope: string) => (scope === "org" ? "Organization" : scope.startsWith("team:") ? "Team" : "Person");
// Achromatic but for "watch": the light success tint fails contrast at badge size.
const TONE: Record<InsightTone, { label: string; variant: "muted" | "outline" | "warning" }> = {
  neutral: { label: "Note", variant: "muted" },
  good: { label: "Good", variant: "outline" },
  watch: { label: "Watch", variant: "warning" },
};

/** Whether the caller may generate any scope: the org, any team, or some of theirs. */
export const mayGenerate = (list: InsightList) => list.may_generate.org || list.may_generate.teams === null || list.may_generate.teams.length > 0;

/** Where a new report is written. Bridge registers no URL scheme, so a browser cannot open it: this is said, not linked. */
export const GENERATE_HINT = "To write a new one, open Bridge on your Mac: Usage, then Insights, then Organization insights.";

function Part({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-2">
      <h4 className="text-meta font-medium text-muted-foreground">{title}</h4>
      {children}
    </div>
  );
}

function Report({ insight }: { insight: Insight }) {
  const { report, names } = insight;
  const named = (text: string) => withNames(text, names);
  return (
    <article aria-label={`${insight.scope_name}: ${named(report.headline)}`} data-insight={insight.insight_id} className="flex flex-col gap-4 rounded-card border border-border p-4">
      <header className="flex flex-col gap-1">
        <p className="text-meta text-muted-foreground">
          {KIND_LABEL(insight.scope)}: {insight.scope_name}
        </p>
        <h3 className="text-ui font-semibold">{named(report.headline)}</h3>
        <p className="text-ui">{named(report.summary)}</p>
      </header>
      {report.highlights.length > 0 ? (
        <Part title="Highlights">
          <ul aria-label="Highlights" className="flex flex-col gap-2">
            {report.highlights.map((item, index) => (
              <li key={index} className="flex items-start gap-2 text-ui" data-tone={item.tone}>
                <Badge variant={TONE[item.tone].variant} size="sm" className="mt-0.5">
                  {TONE[item.tone].label}
                </Badge>
                <span className="min-w-0">
                  <span className="font-medium">{named(item.title)}</span>
                  <span className="block text-muted-foreground">{named(item.detail)}</span>
                </span>
              </li>
            ))}
          </ul>
        </Part>
      ) : null}
      {report.risks.length > 0 ? (
        <Part title="Risks">
          <ul aria-label="Risks" className="flex flex-col gap-2">
            {report.risks.map((item, index) => (
              <li key={index} className="text-ui">
                <span className="font-medium">{named(item.title)}</span>
                <span className="block text-muted-foreground">{named(item.detail)}</span>
              </li>
            ))}
          </ul>
        </Part>
      ) : null}
      {report.recommendations.length > 0 ? (
        <Part title="Recommendations">
          <ol aria-label="Recommendations" className="flex flex-col gap-3">
            {report.recommendations.map((item, index) => (
              <li key={index} className="flex flex-col gap-0.5 text-ui">
                <span className="font-medium">{named(item.title)}</span>
                <span className="text-muted-foreground">Why: {named(item.why)}</span>
                <span>Do: {named(item.action)}</span>
                <span className="text-meta text-muted-foreground">For {item.target === "org" ? "the organization" : named(item.target)}</span>
              </li>
            ))}
          </ol>
        </Part>
      ) : null}
      <footer className="text-meta text-muted-foreground">
        Written by {insight.model} on {insight.harness} for {insight.created_by.name ?? "a former member"}, {insight.created_at.slice(0, 10)}. Every figure was checked against the
        period's usage.
      </footer>
    </article>
  );
}

function Field({ id, label, children }: { id?: string; label: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-2">
      <Label htmlFor={id}>{label}</Label>
      {children}
    </div>
  );
}

type Draft = { key: string; channel: BudgetChannelInput; text: string };
type People = BudgetList["people"];

/** Change where the weekly org digest goes: email people, Slack, or a signed webhook. */
function DigestDialog({
  api,
  orgId,
  settings,
  onClose,
  onSaved,
}: {
  api: Api;
  orgId: string;
  settings: InsightSettingsView;
  onClose: () => void;
  onSaved: (secrets: { label: string; secret: string }[]) => void;
}) {
  const names = useMemo<People>(() => Object.fromEntries(settings.choices.people.map((row) => [row.person_id, { name: row.name, email: row.email }])), [settings]);
  const [emailPeople, setEmailPeople] = useState<string[]>(() => [...new Set(settings.channels.flatMap((channel) => (channel.kind === "email" ? channel.people : [])))]);
  const [kept, setKept] = useState<BudgetChannel[]>(() => settings.channels.filter((channel) => channel.kind !== "email"));
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const [emailPick, setEmailPick] = useState("");
  const [slackUrl, setSlackUrl] = useState("");
  const [hookUrl, setHookUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const draftSeq = useRef(0);
  const channelCount = kept.length + drafts.length + (emailPeople.length > 0 ? 1 : 0);
  const emailChoices = settings.choices.people.filter((row) => !emailPeople.includes(row.person_id));
  const emailTarget = emailChoices.some((row) => row.person_id === emailPick) ? emailPick : (emailChoices[0]?.person_id ?? "");
  const nameOf = (id: string) => names[id]?.name || names[id]?.email || id;
  const full = `The digest goes to at most ${MAX_CHANNELS} channels.`;

  const addDraft = (kind: "slack" | "webhook", url: string, clear: () => void) => {
    const trimmed = url.trim();
    if (!trimmed) return;
    if (channelCount >= MAX_CHANNELS) return setError(full);
    draftSeq.current += 1;
    const key = `${kind}:${draftSeq.current}`;
    setDrafts((current) => [...current, { key, channel: { kind, url: trimmed }, text: `${kind === "slack" ? "Slack" : "Webhook"} ${trimmed}` }]);
    clear();
    setError(null);
  };

  const submit = async () => {
    if (busy) return;
    // Unchanged email recipients keep their channel, and with it any delivery still pending on it.
    const storedEmail = settings.channels.filter((channel) => channel.kind === "email");
    const storedPeople = new Set(storedEmail.flatMap((channel) => (channel.kind === "email" ? channel.people : [])));
    const emailSame = storedEmail.length > 0 && emailPeople.length === storedPeople.size && emailPeople.every((id) => storedPeople.has(id));
    const email: BudgetChannelInput[] = emailSame
      ? storedEmail.map((channel) => ({ channel_id: channel.channel_id }))
      : emailPeople.length > 0
        ? [{ kind: "email", people: emailPeople }]
        : [];
    const channels: BudgetChannelInput[] = [...kept.map((channel) => ({ channel_id: channel.channel_id })), ...drafts.map((draft) => draft.channel), ...email];
    setBusy(true);
    setError(null);
    try {
      const saved = await api.updateInsightSettings(orgId, channels);
      const hints = new Map(saved.channels.map((channel) => [channel.channel_id, channel.kind === "email" ? "" : channel.hint]));
      onSaved(saved.signing_secrets.map((item) => ({ label: hints.get(item.channel_id) ?? item.channel_id, secret: item.secret })));
    } catch (failure) {
      setError(failure);
      setBusy(false);
    }
  };

  return (
    <Dialog open onOpenChange={(next) => (next ? undefined : onClose())}>
      <DialogPopup className="sm:max-w-xl">
        <form
          noValidate
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <DialogHeader>
            <DialogTitle>Weekly digest channels</DialogTitle>
            <DialogDescription>Each organization insight goes here once it is checked. Names never leave Bridge Cloud: the digest reads Person 1, Person 2.</DialogDescription>
          </DialogHeader>
          <DialogPanel className="flex flex-col gap-4">
            <ul aria-label="Digest channels" className="flex flex-col gap-2">
              {emailPeople.length > 0 ? (
                <li className="flex flex-wrap items-center gap-2 text-ui" data-channel="email">
                  <span className="text-muted-foreground">Email</span>
                  {emailPeople.map((id) => (
                    <Badge key={id} variant="outline">
                      {nameOf(id)}
                      <button type="button" className="ml-1 text-muted-foreground hover:text-foreground" aria-label={`Remove ${nameOf(id)}`} onClick={() => setEmailPeople((current) => current.filter((item) => item !== id))}>
                        ×
                      </button>
                    </Badge>
                  ))}
                </li>
              ) : null}
              {kept.map((channel) => (
                <li key={channel.channel_id} className="flex items-center justify-between gap-2 text-ui" data-channel={channel.kind}>
                  <span className="min-w-0 truncate">{channelText(channel, names)}</span>
                  <Button type="button" variant="ghost" size="sm" onClick={() => setKept((current) => current.filter((item) => item.channel_id !== channel.channel_id))}>
                    Remove
                  </Button>
                </li>
              ))}
              {drafts.map((draft) => (
                <li key={draft.key} className="flex items-center justify-between gap-2 text-ui" data-channel={"kind" in draft.channel ? draft.channel.kind : "kept"}>
                  <span className="min-w-0 truncate">{draft.text}</span>
                  <Button type="button" variant="ghost" size="sm" onClick={() => setDrafts((current) => current.filter((item) => item.key !== draft.key))}>
                    Remove
                  </Button>
                </li>
              ))}
              {channelCount === 0 ? <li className="text-meta text-muted-foreground">No channels. Insights still show here and in Bridge.</li> : null}
            </ul>
            <div className="flex items-end gap-2">
              <div className="min-w-0 flex-1">
                <Field label="Email someone">
                  <SelectField
                    label="Email someone"
                    value={emailTarget}
                    placeholder="Everyone is added"
                    disabled={emailChoices.length === 0}
                    onChange={setEmailPick}
                    options={emailChoices.map((row) => ({ value: row.person_id, label: row.name || row.email || row.person_id }))}
                  />
                </Field>
              </div>
              <Button
                type="button"
                variant="outline"
                disabled={!emailTarget || emailPeople.length >= MAX_EMAIL_PEOPLE}
                onClick={() => {
                  if (emailPeople.length === 0 && channelCount >= MAX_CHANNELS) return setError(full);
                  setEmailPeople((current) => [...current, emailTarget]);
                  setEmailPick("");
                }}
              >
                Add email
              </Button>
            </div>
            <div className="flex items-end gap-2">
              <div className="min-w-0 flex-1">
                <Field id="digest-slack" label="Slack incoming webhook URL">
                  <Input id="digest-slack" autoComplete="off" placeholder="https://hooks.slack.com/services/…" value={slackUrl} onChange={(event) => setSlackUrl(event.target.value)} />
                </Field>
              </div>
              <Button type="button" variant="outline" disabled={!slackUrl.trim()} onClick={() => addDraft("slack", slackUrl, () => setSlackUrl(""))}>
                Add Slack
              </Button>
            </div>
            <div className="flex flex-col gap-2">
              <div className="flex items-end gap-2">
                <div className="min-w-0 flex-1">
                  <Field id="digest-webhook" label="Webhook URL">
                    <Input id="digest-webhook" autoComplete="off" placeholder="https://" value={hookUrl} onChange={(event) => setHookUrl(event.target.value)} />
                  </Field>
                </div>
                <Button type="button" variant="outline" disabled={!hookUrl.trim()} onClick={() => addDraft("webhook", hookUrl, () => setHookUrl(""))}>
                  Add webhook
                </Button>
              </div>
              <p className="text-meta text-muted-foreground">Signed with HMAC-SHA256. The signing secret is shown once, after saving.</p>
            </div>
            <Notice error={error} />
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={busy} className={pendingClass(busy) || undefined}>
              Save channels
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}

function DigestSection({ settings, onEdit }: { settings: InsightSettingsView; onEdit: () => void }) {
  const names = Object.fromEntries(settings.choices.people.map((row) => [row.person_id, { name: row.name, email: row.email }]));
  return (
    <Section
      title="Weekly digest"
      action={
        <Button variant="outline" size="sm" onClick={onEdit}>
          Edit channels
        </Button>
      }
    >
      {settings.channels.length === 0 ? (
        <p className="text-ui text-muted-foreground">Organization insights show only here and in Bridge. Add Slack, email or a webhook to send each one.</p>
      ) : (
        <ul aria-label="Digest goes to" className="flex flex-col gap-0.5 text-ui">
          {settings.channels.map((channel) => (
            <li key={channel.channel_id} className="truncate">
              {channelText(channel, names)}
            </li>
          ))}
        </ul>
      )}
      {settings.last_failure ? (
        <p className="text-meta text-destructive" data-failure>
          Last digest failed on {settings.last_failure.at.slice(0, 10)}: {settings.last_failure.error}
        </p>
      ) : null}
    </Section>
  );
}

/** The scopes seen so far, as filter labels: a filtered list still offers the others. */
function withScopes(current: Map<string, string>, insights: Insight[]): Map<string, string> {
  const next = new Map(current);
  for (const insight of insights) next.set(insight.scope, `${insight.scope_name} (${KIND_LABEL(insight.scope)})`);
  return next;
}

type Dialogs = { kind: "channels" } | { kind: "secrets"; secrets: { label: string; secret: string }[] } | null;

export function InsightsScreen({ api, org }: ScreenProps) {
  const admin = org.role === "org_owner" || org.role === "org_admin";
  const [list, setList] = useState<InsightList | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [filter, setFilter] = useState(ALL);
  const [scopes, setScopes] = useState<Map<string, string>>(new Map());
  const [more, setMore] = useState<{ busy: boolean; error: unknown }>({ busy: false, error: null });
  const [settings, setSettings] = useState<InsightSettingsView | null>(null);
  const [settingsError, setSettingsError] = useState<unknown>(null);
  const [dialog, setDialog] = useState<Dialogs>(null);
  const [message, setMessage] = useState<string | null>(null);
  const seq = useRef(0);

  const load = useCallback(async () => {
    seq.current += 1;
    const mine = seq.current;
    setList(null);
    setError(null);
    // A page still loading for the old filter is dropped with it.
    setMore({ busy: false, error: null });
    try {
      const next = await api.insights(org.id, filter === ALL ? {} : { scope: filter });
      if (mine !== seq.current) return;
      setList(next);
      setScopes((current) => withScopes(current, next.insights));
    } catch (failure) {
      if (mine === seq.current) setError(failure);
    }
  }, [api, org.id, filter]);

  const loadSettings = useCallback(async () => {
    if (!admin) return;
    try {
      setSettings(await api.insightSettings(org.id));
      setSettingsError(null);
    } catch (failure) {
      setSettingsError(failure);
    }
  }, [api, org.id, admin]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    void loadSettings();
  }, [loadSettings]);

  const loadMore = async () => {
    if (!list?.next_cursor || more.busy) return;
    const mine = seq.current;
    setMore({ busy: true, error: null });
    try {
      const next = await api.insights(org.id, { ...(filter === ALL ? {} : { scope: filter }), cursor: list.next_cursor });
      if (mine !== seq.current) return;
      setList({ ...next, insights: [...list.insights, ...next.insights] });
      setScopes((current) => withScopes(current, next.insights));
      setMore({ busy: false, error: null });
    } catch (failure) {
      if (mine === seq.current) setMore({ busy: false, error: failure });
    }
  };

  const periods = useMemo(() => groupByPeriod(list?.insights ?? []), [list]);

  const generates = list !== null && mayGenerate(list);
  const scopeOptions = [{ value: ALL, label: "All scopes" }, ...[...scopes].sort((a, b) => a[1].localeCompare(b[1])).map(([value, label]) => ({ value, label }))];

  return (
    <section aria-labelledby="insights-title">
      <Heading
        id="insights-title"
        title="Insights"
        description="Short reports on agent usage, written by a model on your own Bridge from each period's figures. Bridge Cloud keeps a report only when every figure and person in it is in those figures."
      />
      <div className="flex flex-col gap-5">
        {message ? <Notice tone="success" error={message} /> : null}
        {admin ? (
          settings ? (
            <DigestSection
              settings={settings}
              onEdit={() => {
                setMessage(null);
                setDialog({ kind: "channels" });
              }}
            />
          ) : (
            <Notice error={settingsError} />
          )
        ) : null}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <h2 className="text-ui font-semibold">Reports</h2>
            {generates ? (
              <p className="text-meta text-muted-foreground" data-generate>
                {GENERATE_HINT}
              </p>
            ) : null}
          </div>
          <SelectField label="Scope" value={filter} onChange={setFilter} options={scopeOptions} />
        </div>
        <Notice error={error} />
        {list === null ? (
          error ? null : (
            <SkeletonRegion label="Loading insights">
              <SkeletonRows rows={4} />
            </SkeletonRegion>
          )
        ) : (
          <>
            {list.level === 0 ? (
              <p className="text-ui text-muted-foreground">
                Agent telemetry is off, so there are no figures to report on.{" "}
                {admin ? <AppLink href={`/${org.id}/policy`}>Turn it on in Policy</AppLink> : "An org owner or admin can turn it on."}
              </p>
            ) : null}
            {periods.length === 0 ? (
              <p className="rounded-card border border-dashed border-border px-4 py-6 text-center text-ui text-muted-foreground">
                No insights yet. {generates ? "Generate one in Bridge, under Usage." : "An admin generates them in Bridge."}
              </p>
            ) : (
              periods.map((group) => (
                <section key={group.key} aria-label={periodText(group.period)} data-period={group.key} className="flex flex-col gap-3">
                  <h3 className="text-meta font-medium text-muted-foreground">{periodText(group.period)}</h3>
                  {group.insights.map((insight) => (
                    <Report key={insight.insight_id} insight={insight} />
                  ))}
                </section>
              ))
            )}
            <Notice error={more.error} />
            {list.next_cursor ? (
              <div className="flex justify-center">
                <Button variant="outline" disabled={more.busy} className={pendingClass(more.busy) || undefined} onClick={() => void loadMore()}>
                  Load older insights
                </Button>
              </div>
            ) : null}
          </>
        )}
      </div>
      {dialog?.kind === "channels" && settings ? (
        <DigestDialog
          api={api}
          orgId={org.id}
          settings={settings}
          onClose={() => setDialog(null)}
          onSaved={(secrets) => {
            setMessage("Saved where the weekly digest goes.");
            setDialog(secrets.length > 0 ? { kind: "secrets", secrets } : null);
            void loadSettings();
          }}
        />
      ) : null}
      {dialog?.kind === "secrets" ? <SecretsDialog secrets={dialog.secrets} onClose={() => setDialog(null)} /> : null}
    </section>
  );
}
