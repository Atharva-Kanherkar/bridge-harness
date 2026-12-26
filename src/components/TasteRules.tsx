import { useCallback, useEffect, useRef, useState } from "react";
import { FileText, SearchX } from "lucide-react";
import { Button } from "@/components/ui/button";
import { DisclosureRow, Reveal } from "@/components/ui/disclosure";
import { PaneState } from "@/components/ui/pane";
import { ScreenHeading } from "@/components/ui/screen";
import type { RailGroup } from "@/components/ui/section-rail";
import { SkeletonRows } from "@/components/ui/skeleton";
import { UndoBar } from "@/components/ui/undo-bar";
import { bridgeApi } from "../api";
import { friendlyError } from "../errors";
import type { CloudOwner, MemoryRecord, PermissionSuggestion } from "../protocol/generated/protocol";
import { useLatest } from "../useLatest";
import { useUndo } from "../useUndo";
import { LearnFromChatDialog, type LearnChat } from "./LearnFromChat";
import { ProposeDialog, proposeTargets, TeamPlaybooks } from "./TeamPlaybooks";
import { ACCOUNT_SCOPE, count, rowKey } from "./memory/model";
import { NewRule } from "./memory/NewRule";
import { RuleFiles } from "./memory/RuleFiles";
import { placeLabel, RuleRow, type RuleActions } from "./memory/RuleRow";
import { NoRows, RowGroup, Sections } from "./memory/sections";
import { ShareRule } from "./memory/ShareRule";
import { useAnswers, useStories } from "./memory/useMemoryData";

// Memory's Taste tab: rules learned from the times you corrected an agent, from
// the review findings you edit and drop, and the ones you write yourself. A
// correction is active at once when memory saves by itself; what reviews teach
// waits here for you. Every rule opens onto what is behind it.

/** A place is its own scope key: `account:local` or `project:owner/repo`. */
export type TasteSection = "all" | "waiting" | "paused" | "playbooks" | `account:${string}` | `project:${string}`;

type Rules = { waiting: MemoryRecord[]; active: MemoryRecord[]; paused: MemoryRecord[]; neverUsed: ReadonlySet<string>; suggested: PermissionSuggestion[] };

const askEvidence = (id: string) => bridgeApi.getTasteEvidence(id);
const suggestionKey = (item: PermissionSuggestion) => `suggestion:${item.key}`;

/** Requests the person keeps answering the same way. Bridge grants nothing from
 *  them: an allow points at chat access, a decline can become a rule. */
function Suggestion({ item, busy, onRule, onDismiss }: { item: PermissionSuggestion; busy: boolean; onRule: () => void; onDismiss: () => void }) {
  const allowed = item.verdict === "allowed";
  return <DisclosureRow data-suggestion={item.key}
    title={<>You {allowed ? "allowed" : "said no to"} <code className="font-mono text-caption">{item.pattern || item.tool}</code> {count(item.count, "time")} in {count(item.sessions, "chat")}.</>}
    meta={`${placeLabel(item.scopeKey)} · ${allowed ? "To stop being asked, give chats there more access under Settings, Chats. Bridge grants nothing on its own." : "Make it a rule, and agents stop asking to run it."}`}
    end={<>
      <Button variant="ghost" size="compact" disabled={busy} onClick={onDismiss}>Dismiss</Button>
      {!allowed && <Button variant="outline" size="compact" disabled={busy} onClick={onRule}>Make it a rule</Button>}
    </>} />;
}

export function TasteRules({ chats, section, onSection, query, onQuery, onError, onCount }: {
  /** Chats that can be read on request, newest first. */
  chats?: readonly LearnChat[];
  section: TasteSection;
  onSection: (section: TasteSection) => void;
  query: string;
  onQuery: (query: string) => void;
  onError: (message: string) => void;
  onCount?: (waiting: number) => void;
}) {
  const [rules, setRules] = useState<Rules>();
  const [version, setVersion] = useState(0);
  const [owners, setOwners] = useState<CloudOwner[]>([]);
  // Sharing copies through Taste rules sync; proposing does not need it.
  const [tasteSync, setTasteSync] = useState(false);
  const [drafts, setDrafts] = useState(0);
  const [openId, setOpenId] = useState<string | null>(null);
  const [files, setFiles] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [dialog, setDialog] = useState<"learn" | "write" | { share: MemoryRecord }>();
  const [proposing, setProposing] = useState<MemoryRecord>();
  const [proposed, setProposed] = useState(0);
  const [notice, setNotice] = useState<string>();
  const report = useLatest(onError);
  const counted = useLatest(onCount);
  const undo = useUndo(onError);
  const { hidden, folded, now, later } = undo;
  const stories = useStories(version);
  const evidence = useAnswers(version, askEvidence);

  const newestLoad = useRef(0);
  const load = useCallback(async () => {
    const ticket = ++newestLoad.current;
    const [waiting, active, paused, hints] = await Promise.all([
      bridgeApi.listTasteRules("proposed"), bridgeApi.listTasteRules("active"), bridgeApi.listTasteRules("paused"), bridgeApi.listPermissionSuggestions(),
    ]);
    await folded();
    // A slow read must not cover a newer one.
    if (ticket !== newestLoad.current) return;
    setRules({ waiting: waiting.rules, active: active.rules, paused: paused.rules, neverUsed: new Set(active.neverUsed ?? []), suggested: hints.suggestions });
    setVersion(current => current + 1);
    counted.current?.(waiting.rules.length + hints.suggestions.length);
  }, [folded, counted]);

  useEffect(() => {
    const reads = newestLoad;
    const read = () => void load().catch(cause => report.current(friendlyError(cause, "Couldn't load your taste rules.")));
    read();
    // A chat that goes quiet can teach a rule while this tab is open.
    const stop = bridgeApi.onMemoryChanged(read);
    return () => { reads.current += 1; void stop.then(unlisten => unlisten()).catch(() => undefined); };
  }, [load, report]);

  useEffect(() => {
    let ticket = 0;
    const loadOwners = async () => {
      const request = ++ticket;
      try {
        const status = await bridgeApi.syncStatus();
        if (request !== ticket) return;
        const next = status.available ? (await bridgeApi.listCloudOwners()).owners : [];
        if (request !== ticket) return;
        setOwners(next);
        setTasteSync(status.collections.some(entry => entry.collection === "taste_rule" && entry.enabled));
      } catch {
        if (request === ticket) setOwners([]);
      }
    };
    void loadOwners();
    const stop = bridgeApi.onAccountChanged(() => { setOwners([]); void loadOwners(); });
    return () => { ticket += 1; void stop.then(unlisten => unlisten()).catch(() => undefined); };
  }, []);

  const inOrg = owners.some(owner => owner.kind === "org" && owner.orgId);
  // Drafts a chat left for the person, so the rail can say they wait.
  useEffect(() => {
    if (!inOrg) return;
    let live = true;
    void bridgeApi.listPlaybookDrafts().then(found => { if (live) setDrafts(found.drafts.length); }).catch(() => {});
    return () => { live = false; };
  }, [inOrg, section, proposed]);

  const act = async (work: () => Promise<unknown>, failure: string) => {
    setBusy(true);
    try { await work(); await load(); return true; } catch (cause) { onError(friendlyError(cause, failure)); return false; } finally { setBusy(false); }
  };
  /** The rule leaves this list for another one, and may come back to it. */
  const send = (rule: MemoryRecord, failure: string, change: () => Promise<unknown>) => void now({ ids: [rowKey(rule)], failure, returns: true, run: async () => { await change(); await load(); } });
  const actions: RuleActions = {
    edit: (rule, body) => act(async () => {
      const saved = await bridgeApi.supersedeMemoryRecord(rule.id, body);
      setOpenId(current => current === rule.id ? saved.id : current);
    }, "Couldn't edit that rule."),
    pause: rule => send(rule, "Couldn't pause that rule.", () => bridgeApi.setTasteRuleState(rule.id, { state: "paused" })),
    resume: rule => send(rule, "Couldn't resume that rule.", () => bridgeApi.setTasteRuleState(rule.id, { state: "active" })),
    pin: rule => void act(() => bridgeApi.setTasteRuleState(rule.id, { pinned: !rule.pinned }), "Couldn't pin that rule."),
    remove: rule => later({ ids: [rowKey(rule)], message: "Rule deleted. It won't come back.", failure: "Couldn't delete that rule.", run: async () => { await bridgeApi.deleteMemoryRecord(rule.id); await load(); } }),
    answer: (rule, keep) => {
      const run = async () => { await bridgeApi.reviewMemoryRecords(keep ? [rule.id] : [], keep ? [] : [rule.id], rule.scopeKey); await load(); };
      if (keep) void now({ ids: [rowKey(rule)], failure: "Couldn't save that rule.", run });
      else later({ ids: [rowKey(rule)], message: "Nobody will follow it", failure: "Couldn't turn that rule down.", run });
    },
    share: tasteSync && owners.some(owner => owner.kind === "team") ? rule => { setNotice(undefined); setDialog({ share: rule }); } : undefined,
    propose: proposeTargets(owners).length > 0 ? rule => { setNotice(undefined); setProposing(rule); } : undefined,
  };

  const here = (list: readonly MemoryRecord[]) => list.filter(rule => !hidden.has(rowKey(rule)));
  const active = rules?.active ?? [];
  const suggested = (rules?.suggested ?? []).filter(item => !hidden.has(suggestionKey(item)));
  // What applies everywhere reads first, then the projects by name.
  const places = [...new Set(active.map(rule => rule.scopeKey))].sort((a, b) => Number(b === ACCOUNT_SCOPE) - Number(a === ACCOUNT_SCOPE) || a.localeCompare(b));
  const groups: RailGroup<TasteSection>[] = [
    { items: [
      { value: "all", label: "All rules", count: here(active).length },
      { value: "waiting", label: "Waiting for you", count: here(rules?.waiting ?? []).length + suggested.length },
      { value: "paused", label: "Paused", count: here(rules?.paused ?? []).length },
    ] },
    ...(places.length > 0 ? [{ label: "Where they apply", items: places.map(place => ({ value: place as TasteSection, label: placeLabel(place), count: here(active.filter(rule => rule.scopeKey === place)).length })) }] : []),
    ...(inOrg ? [{ label: "Your team", items: [{ value: "playbooks" as const, label: "Team playbooks", count: drafts }] }] : []),
  ];
  const current = groups.some(group => group.items.some(item => item.value === section)) ? section : "all";
  const place = places.find(scopeKey => scopeKey === current);

  const row = (rule: MemoryRecord, named: boolean) => <RuleRow key={rule.id} rule={rule} place={named} neverUsed={rules?.neverUsed.has(rule.id)} busy={busy}
    open={openId === rule.id} onOpen={open => setOpenId(open ? rule.id : null)} undo={undo} stories={stories} evidence={evidence} actions={actions} />;
  const list = (label: string, records: readonly MemoryRecord[], named: boolean) => <div role="group" aria-label={label} className="border-t border-foreground/8">{records.map(rule => row(rule, named))}</div>;
  const write = <>
    {chats && <Button variant="outline" onClick={() => setDialog("learn")}>Learn from a chat</Button>}
    <Button variant="outline" onClick={() => setDialog("write")}>New rule</Button>
  </>;

  const words = query.trim().toLowerCase();
  const body = () => {
    if (!rules) return <><ScreenHeading title="How you like things done" /><SkeletonRows label="Loading your taste" rows={5} density="flush" /></>;
    if (words) {
      const found = [...rules.active, ...rules.waiting, ...rules.paused].filter(rule => `${rule.body}\n${placeLabel(rule.scopeKey)}`.toLowerCase().includes(words));
      return <>
        <ScreenHeading title={found.length === 0 ? "Nothing matches" : `${count(here(found).length, "rule")} for “${query.trim()}”`} description="Searches your rules and where they apply." />
        {found.length === 0 ? <PaneState plain icon={SearchX} title="No rules match your search" action={<Button variant="outline" onClick={() => onQuery("")}>Show all rules</Button>}>Try another word.</PaneState>
          : list("Rules found", found, true)}
      </>;
    }
    if (current === "waiting") {
      const none = here(rules.waiting).length + suggested.length === 0;
      return <>
        <ScreenHeading title={none ? "Nothing is waiting" : "Should agents follow these?"} description="Bridge noticed these from your corrections, reviews and approvals. What reviews teach always waits for you." />
        {none && <NoRows>You have answered everything.</NoRows>}
        {rules.waiting.length > 0 && !none && list("Taste rules waiting for you", rules.waiting, true)}
        {rules.suggested.length > 0 && <div className="mt-8"><RowGroup title="From your approvals" open={suggested.length > 0}>
          {rules.suggested.map(item => <Reveal key={item.key} open={!hidden.has(suggestionKey(item))}><Suggestion item={item} busy={busy}
            onDismiss={() => void now({ ids: [suggestionKey(item)], failure: "Couldn't dismiss that suggestion.", run: async () => { await bridgeApi.dismissPermissionSuggestion(item.key); await load(); } })}
            onRule={() => void now({ ids: [suggestionKey(item)], failure: "Couldn't write that rule.", run: async () => {
              await bridgeApi.addTasteRule({
                scopeKey: item.scopeKey.startsWith("project:") ? item.scopeKey : ACCOUNT_SCOPE,
                kind: "code_prefer",
                body: `Don't run \`${item.pattern || item.tool}\` without asking me first.`,
              });
              await bridgeApi.dismissPermissionSuggestion(item.key);
              await load();
            } })} /></Reveal>)}
        </RowGroup></div>}
      </>;
    }
    if (current === "paused") return <>
      <ScreenHeading title="Paused" description="No agent or review follows these until you resume them. A learned rule pauses itself when what it leads to keeps getting dropped." />
      {here(rules.paused).length === 0 ? <NoRows>Nothing is paused.</NoRows> : list("Paused taste rules", rules.paused, true)}
    </>;
    if (current === "playbooks") return <TeamPlaybooks owners={owners} refresh={proposed} onError={onError} />;
    if (place) {
      const isProject = place !== ACCOUNT_SCOPE;
      return <>
        <ScreenHeading title={placeLabel(place)} description={isProject ? "Agents and reviews follow these in this project." : "Agents and reviews follow these everywhere."} action={<>
          {isProject && <Button variant="outline" aria-expanded={files === place} onClick={() => setFiles(shown => shown === place ? undefined : place)}><FileText aria-hidden="true" />Rule files</Button>}
          <Button variant="outline" onClick={() => setDialog("write")}>New rule</Button>
        </>} />
        <Reveal open={files === place}><RuleFiles scopeKey={place} onError={onError} onChanged={() => void load()} /></Reveal>
        {list(`Taste rules for ${placeLabel(place)}`, active.filter(rule => rule.scopeKey === place), false)}
      </>;
    }
    return <>
      <ScreenHeading title="How you like things done" description="Correct an agent once, and the next one gets it right. Delete a rule and it won't come back." action={write} />
      {active.length === 0 && <NoRows>No rules yet. Correct an agent in a chat and the rule appears here once the chat has been quiet for a while. You can also have a chat read now, or write a rule yourself.</NoRows>}
      {places.map((scopeKey, index) => {
        const inPlace = active.filter(rule => rule.scopeKey === scopeKey);
        return <RowGroup key={scopeKey} index={index} title={placeLabel(scopeKey)} note={here(inPlace).length} open={here(inPlace).length > 0}>{inPlace.map(rule => row(rule, false))}</RowGroup>;
      })}
    </>;
  };

  return <>
    <Sections label="Taste sections" groups={groups} value={current} onChange={next => { onQuery(""); setOpenId(null); setNotice(undefined); onSection(next); }}>
      {notice && <p role="status" className="mb-6 animate-row-rise rounded-control bg-foreground/5 px-4 py-2.5 text-ui text-foreground">{notice}</p>}
      {body()}
    </Sections>
    {dialog === "learn" && <LearnFromChatDialog chats={chats} onClose={() => setDialog(undefined)} />}
    {dialog === "write" && <NewRule scopeKey={place ?? ACCOUNT_SCOPE} places={places.filter(scopeKey => scopeKey !== ACCOUNT_SCOPE)} onClose={() => setDialog(undefined)} onSave={rule => act(async () => {
      const saved = await bridgeApi.addTasteRule(rule);
      setOpenId(saved.id);
      if (current !== "all" && current !== rule.scopeKey) onSection("all");
    }, "Couldn't save that rule.")} />}
    {typeof dialog === "object" && <ShareRule rule={dialog.share} owners={owners} onClose={() => setDialog(undefined)} onShared={team => {
      setDialog(undefined);
      setNotice(`Shared rule with ${team}. Your personal rule is unchanged.`);
      void load().catch(cause => onError(friendlyError(cause, "Couldn't load your taste rules.")));
    }} />}
    <ProposeDialog rule={proposing} owners={owners} onClose={() => setProposing(undefined)}
      onDone={message => { setProposing(undefined); setNotice(message); setProposed(sent => sent + 1); }} />
    <UndoBar notice={undo.notice} onUndo={undo.undo} />
  </>;
}
