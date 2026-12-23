import { useContext, useEffect, useState } from "react";
import { AppWindow, ArrowUpRight, Check, LockKeyhole, MessageSquareWarning, Pencil, RotateCcw } from "lucide-react";
import { Pin, Pinned } from "./pinIcons";
import type { CallToolResult } from "@modelcontextprotocol/client";
import { bridgeApi } from "../api";
import { friendlyError } from "../errors";
import type { ConversationItem } from "../conversation";
import type { LockPersonalAppResult, PersonalAppDraft } from "../protocol/generated/protocol";
import { personalAppReference, personalAppTool } from "../transcript/personalApp";
import { accountName, connectionChanges, connectionExtras, connectionLabel, connectionNote, connectionPhrase, NOTHING_SENT, PREVIEW_READS_UNAVAILABLE, projectName } from "./personalAppShared";
import { PersonalAppOpenCard } from "./PersonalAppOpenCall";
import { McpAppFrame, useRetainedFrame, type FrameState } from "../mcp-apps/McpAppFrame";
import { useDarkTheme } from "../appearance";
import { FrameActionsContext } from "../mcp-apps/frameActions";
import { editAppRequest, useAppNavigation } from "../apps/navigation";
import { setPinned } from "../apps/pins";
import { APP_GLYPHS, personalKey } from "../apps/registry";
import { usePersonalApps } from "../apps/store";
import { Button } from "./ui/button";
import { Skeleton, SkeletonRegion } from "@/components/ui/skeleton";

export const APP_OFF_PREVIEW = "This app is turned off, so its preview makes no calls. Turn it on in the Store to try it.";
const STALE_REVIEW = "This app changed while you were reviewing. This is what the version adds now.";
/** How many simulated writes the card lists, newest first. */
const SHOWN_SIMULATED = 5;

/** One write the preview only simulated: the host's record of it. */
type Simulated = { id: number; tool: string; argumentsJson: string };

const FRAME_STATUS: Record<FrameState, string> = { loading: "Starting", waiting: "Starting", ready: "Ready", failed: "Didn't start" };

function DraftCard({ sessionId, draftId, contentHash, readOnly }: { sessionId: string; draftId: string; contentHash: string; readOnly: boolean }) {
  const [draft, setDraft] = useState<PersonalAppDraft>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  // Each Try again reads the draft afresh.
  const [attempt, setAttempt] = useState(0);
  const [wider, setWider] = useState<Extract<LockPersonalAppResult, { kind: "widens" }>>();
  // The comparison the person was shown is no longer the one core would make.
  const [stale, setStale] = useState(false);
  const [lockedVersion, setLockedVersion] = useState<number>();
  // Where the view's start stands, and whether a call from it ever answered:
  // a view that initialized is ready, which says nothing about its tools.
  const [frameState, setFrameState] = useState<FrameState>("loading");
  const [tried, setTried] = useState(false);
  const [simulated, setSimulated] = useState<Simulated[]>([]);
  const [notice, setNotice] = useState("");
  const actions = useContext(FrameActionsContext);
  const navigation = useAppNavigation();
  const saved = usePersonalApps().find(entry => entry.app.id === draft?.appId);
  const dark = useDarkTheme();
  // Every preview call the view waits on holds the frame: it stays mounted
  // wherever the card scrolls until the call answers.
  const [ref, live, hold] = useRetainedFrame<HTMLDivElement>();
  const [height, setHeight] = useState(320);
  // Settled before the frame mounts: WebRTC must already be off when the view's
  // document is created, or it keeps the constructor it started with.
  const [isolated, setIsolated] = useState<boolean>();
  useEffect(() => {
    let current = true;
    void bridgeApi.isolateAppPreviews().then(value => value === true, () => false).then(value => { if (current) setIsolated(value); });
    return () => { current = false; };
  }, []);
  useEffect(() => {
    let current = true;
    void bridgeApi.getPersonalAppDraft({ sessionId, draftId, contentHash }).then(value => { if (current) { setDraft(value); setError(""); } }, reason => { if (current) setError(friendlyError(reason, "Couldn't load the app preview.")); });
    return () => { current = false; };
  }, [sessionId, draftId, contentHash, attempt]);

  // The catalogue knows first when the app is turned off or on again; the
  // draft's own answer covers the time before the catalogue loads.
  const off = saved ? !saved.enabled : draft?.appOff === true;
  const ready = frameState === "ready";

  const lock = async (accept: boolean) => {
    if (readOnly || busy || !draft || draft.locked || !ready || (accept && !wider)) return;
    // The acceptance names the comparison the person saw. An older daemon
    // sends no review, and none goes back to it.
    const review = accept ? wider?.review : undefined;
    setBusy(true); setError("");
    try {
      const result = await bridgeApi.lockPersonalApp({ draftId, contentHash, allowWider: accept, ...(review ? { review } : {}) });
      if (result.kind === "widens") { setStale(accept); setWider(result); }
      else { setDraft({ ...draft, locked: true }); setLockedVersion(result.app.version); setWider(undefined); setStale(false); }
    } catch (reason) {
      // An acceptance core refused is spent: the next Lock compares afresh.
      if (accept) { setWider(undefined); setStale(false); }
      setError(friendlyError(reason, "Couldn't lock this version."));
    }
    finally { setBusy(false); }
  };
  if (!draft) return error
    ? <div ref={ref} role="alert" className="space-y-2 rounded-card border border-dashed border-border px-4 py-3 text-xs text-muted-foreground">
      <p>{error}</p>
      <div className="flex flex-wrap gap-2">
        <Button size="xs" variant="outline" onClick={() => { setError(""); setAttempt(count => count + 1); }}><RotateCcw aria-hidden="true" />Try again</Button>
        {!readOnly && actions?.ask && <Button size="xs" variant="ghost" onClick={() => actions.ask?.("That app preview is no longer available. Draft it again with apps_draft so I can preview and lock it. ")}>Ask for a new preview</Button>}
      </div>
    </div>
    : <div ref={ref}><SkeletonRegion label="Loading app preview"><Skeleton className="h-40 rounded-card" /></SkeletonRegion></div>;
  const run = async (tool: string, args: Record<string, unknown>): Promise<CallToolResult> => {
    if (readOnly) throw new Error("Live tools are unavailable in history");
    if (off) throw new Error(APP_OFF_PREVIEW);
    const write = draft.writes.includes(tool);
    // A write is a dry-run stub that echoes the view's own arguments. A read
    // returns real data, so it needs a view that cannot reach the network.
    if (!write && isolated !== true) throw new Error(PREVIEW_READS_UNAVAILABLE);
    const result = await bridgeApi.previewPersonalAppTool({ sessionId, draftId, contentHash, tool, arguments: args });
    if (!result || typeof result !== "object" || !("content" in result) || !Array.isArray(result.content)) throw new Error("Invalid MCP preview result");
    setTried(true);
    // Whatever the view makes of the stub ("Sent!"), the card says what happened.
    if (write) setSimulated(current => [{ id: (current[0]?.id ?? 0) + 1, tool, argumentsJson: JSON.stringify(args, null, 2) }, ...current].slice(0, SHOWN_SIMULATED));
    return result as CallToolResult;
  };
  const callTool = (tool: string, args: Record<string, unknown>) => hold(run(tool, args));
  // Each part of the connection that changes, so an account or a project
  // change reads differently even when the agent and server stay the same.
  // An older daemon sends no connections and keeps its one sentence.
  const targetChanges = wider?.before && wider.after ? connectionChanges(wider.before, wider.after) : [];
  const revise = () => actions?.ask?.(draft.locked ? editAppRequest({ id: draft.appId, name: draft.name, version: lockedVersion }) : `Revise the personal app “${draft.name}” (app_id: ${draft.appId}), starting from the preview ${contentHash}. Keep its current server and tool access unless I ask to change them. `);
  const pinned = saved?.pinned !== null && saved?.pinned !== undefined;
  const pin = async () => {
    const result = await setPinned(personalKey(draft.appId), true);
    setNotice(result.ok ? `Pinned ${draft.name} to the sidebar.` : result.message);
  };
  const state = off ? "off" : draft.locked ? "locked" : "preview";
  return <div ref={ref} data-personal-app-state={state} data-preview-state={frameState} className="min-w-0 overflow-hidden rounded-card border border-border bg-card text-foreground">
    <div className="flex items-center gap-2.5 border-b border-border px-4 py-3">
      <AppWindow size={16} className="shrink-0 text-muted-foreground" aria-hidden="true" />
      <div className="min-w-0 flex-1"><div className="truncate text-sm font-medium">{draft.name}</div><div className="truncate text-xs text-muted-foreground">{[draft.server, `via ${connectionLabel(draft.harness)}`, ...connectionExtras(draft)].join(" · ")}</div></div>
      {!readOnly && !off && !(draft.locked && !ready && frameState !== "failed") && <span data-preview-status className="rounded-full border border-border px-2 py-0.5 text-xs text-muted-foreground">{FRAME_STATUS[frameState]}{ready ? tried ? " · Tried" : " · Untested" : ""}</span>}
      <span className="rounded-full border border-border px-2 py-0.5 text-xs text-muted-foreground">{off ? "Off" : draft.locked ? lockedVersion ? `Locked · v${lockedVersion}` : "Locked" : "Preview"}</span>
    </div>
    <div className="space-y-2 border-b border-border px-4 py-3 text-xs text-muted-foreground">
      <p>{draft.intent}</p>
      {off
        ? <div className="flex flex-wrap items-center gap-2 text-foreground"><p className="min-w-0 flex-1">{APP_OFF_PREVIEW}</p>{navigation && <Button size="xs" variant="outline" onClick={() => navigation.openApp("store")}><APP_GLYPHS.store aria-hidden="true" />Open the Store</Button>}</div>
        : readOnly ? <p className="text-foreground">History preview. Live tools and changes are disabled.</p>
        : draft.locked ? <p className="text-foreground">Preview only. This version is locked, and writes on this card are still simulated. Open the app to use it for real.</p>
        : <p className="text-foreground">Preview only. Writes here are simulated: nothing is sent until you lock the app and approve a request in it.</p>}
      {connectionNote(draft.harness) && <p>{connectionNote(draft.harness)}</p>}
      {!readOnly && !off && isolated === false && <p>{PREVIEW_READS_UNAVAILABLE}</p>}
      <details><summary className="cursor-pointer">Access · {draft.reads.length} {draft.reads.length === 1 ? "read" : "reads"} · {draft.writes.length} {draft.writes.length === 1 ? "write" : "writes"}</summary>
        <div className="mt-2 space-y-1 break-words"><p>Reads: {draft.reads.join(", ") || "None"}</p><p>Writes: {draft.writes.join(", ") || "None"}</p><p>Account: {accountName(draft.account)}</p><p>Project: {projectName(draft.cwd)}</p><p className="break-all font-mono text-micro">{contentHash}</p></div>
      </details>
    </div>
    {live && isolated !== undefined ? <McpAppFrame title={`${draft.name} preview`} input={(draft.sampleArgs ?? {}) as Record<string, unknown>} theme={dark ? "dark" : "light"}
      personalView={{ html: draft.viewHtml, resourceUri: `ui://bridge/personal/${draft.appId}@${contentHash}` }}
      onToolCall={callTool} initialHeight={height} onHeight={setHeight} onState={setFrameState} retryLabel="Retry preview" requireHandshake={!draft.locked} /> : <div aria-hidden="true" style={{ height }} />}
    {simulated.length > 0 && <ul aria-label="Simulated actions" className="space-y-2 border-t border-border px-4 py-3 text-xs">
      {simulated.map(action => <li key={action.id} className="rounded-panel border border-border bg-muted/40 p-2.5">
        <p className="font-medium text-foreground">{NOTHING_SENT}</p>
        <p className="mt-0.5 break-words text-muted-foreground">{action.tool} would go to {connectionPhrase(draft)}.</p>
        <details className="mt-1 text-muted-foreground"><summary className="cursor-pointer">Arguments</summary><pre className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap break-all font-mono text-micro text-foreground">{action.argumentsJson}</pre></details>
      </li>)}
    </ul>}
    <div className="space-y-3 border-t border-border px-4 py-3">
      {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
      <p role="status" className={notice ? "text-xs text-foreground" : "sr-only"}>{notice}</p>
      {frameState === "failed" && !readOnly && <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <p className="min-w-0 flex-1">A preview that doesn't start can't be locked. Retry it above, or ask the chat to fix its view.</p>
        {actions?.ask && <Button size="xs" variant="outline" onClick={() => actions.ask?.(`The preview of “${draft.name}” (app_id: ${draft.appId}) never started: its view did not complete the MCP Apps handshake (ui/initialize, then ui/notifications/initialized). Fix the view and draft it again with apps_draft. `)}><MessageSquareWarning aria-hidden="true" />Fix in chat</Button>}
      </div>}
      {wider && <div role="group" aria-label="Confirm wider access" className="space-y-2 rounded-panel border border-border bg-muted/40 p-3 text-xs">
        <p className="font-medium">This version adds access</p>
        {stale && <p role="alert">{STALE_REVIEW}</p>}
        {wider.targetChanged && (targetChanges.length > 0
          ? targetChanges.map(change => <p key={change} className="break-words">{change}</p>)
          : <p>Target changes to {draft.server} via {connectionLabel(draft.harness)}.</p>)}
        {wider.addedReads.length > 0 && <p className="break-words">New reads: {wider.addedReads.join(", ")}</p>}
        {wider.addedWrites.length > 0 && <p className="break-words">New writes: {wider.addedWrites.join(", ")}</p>}
        <div className="flex gap-2"><Button size="xs" disabled={busy || readOnly || !ready} onClick={() => void lock(true)}>Allow access and lock</Button><Button size="xs" variant="ghost" disabled={busy} onClick={() => { setWider(undefined); setStale(false); }}>Cancel</Button></div>
      </div>}
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" loading={busy && !draft.locked} disabled={readOnly || busy || draft.locked || Boolean(wider) || !ready} onClick={() => void lock(false)}>
          {draft.locked ? <Check aria-hidden="true" /> : <LockKeyhole aria-hidden="true" />}{draft.locked ? "Version locked" : "Lock version"}
        </Button>
        {draft.locked && !readOnly && navigation && saved?.enabled && <Button size="sm" variant="outline" onClick={() => navigation.openApp(personalKey(draft.appId))}><ArrowUpRight aria-hidden="true" />Open now</Button>}
        {draft.locked && !readOnly && saved?.enabled && <Button size="sm" variant="ghost" disabled={pinned} onClick={() => void pin()}>
          {pinned ? <><Pinned aria-hidden="true" />Pinned</> : <><Pin aria-hidden="true" />Pin</>}
        </Button>}
        <Button size="sm" variant="ghost" disabled={readOnly || busy || !actions?.ask} onClick={revise}><Pencil aria-hidden="true" />{draft.locked ? "Edit in chat" : "Revise"}</Button>
      </div>
    </div>
  </div>;
}

/** A personal-app call in the transcript: a draft's preview or an opened app. */
export function PersonalAppDraftCall({ item, sessionId, readOnly = false }: { item: ConversationItem; sessionId?: string; readOnly?: boolean }) {
  const opening = personalAppTool(item) === "open";
  const reference = personalAppReference(item);
  if (!sessionId) return <p className="py-2 text-xs text-muted-foreground">Open the original chat to view this app.</p>;
  if (!reference) {
    const failed = opening ? "App not opened. The reason went back to the chat." : "App not drafted. The reason went back to the chat.";
    if (item.status === "inProgress") return <SkeletonRegion label={opening ? "Opening an app" : "Drafting an app"}><Skeleton className="h-40 rounded-card" /></SkeletonRegion>;
    return <div className="px-1.5 py-2 text-xs text-muted-foreground">{failed}</div>;
  }
  if (reference.kind === "open") return <PersonalAppOpenCard key={`${sessionId}:${reference.openId}:${reference.contentHash}`} sessionId={sessionId} openId={reference.openId} contentHash={reference.contentHash} readOnly={readOnly} />;
  return <DraftCard key={`${sessionId}:${reference.draftId}:${reference.contentHash}`} sessionId={sessionId} draftId={reference.draftId} contentHash={reference.contentHash} readOnly={readOnly} />;
}
