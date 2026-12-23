import { useContext, useEffect, useRef, useState } from "react";
import { AppWindow, CircleAlert, Pencil, RotateCcw, ShieldCheck } from "lucide-react";
import type { CallToolResult } from "@modelcontextprotocol/client";
import { bridgeApi } from "../api";
import { errorMessage, friendlyError } from "../errors";
import type { PersonalAppOpen } from "../protocol/generated/protocol";
import { McpAppFrame, useRetainedFrame } from "../mcp-apps/McpAppFrame";
import { ConnectorApprovalSheet } from "./ConnectorApprovalSheet";
import { useDarkTheme } from "../appearance";
import { accountName, connectionExtras, connectionLabel, connectionNote, connectionPhrase, LIVE_READS_UNAVAILABLE, projectName } from "./personalAppShared";
import { FrameActionsContext } from "../mcp-apps/frameActions";
import { useLatest } from "../useLatest";
import { editAppRequest, useAppNavigation } from "../apps/navigation";
import { HarnessMark } from "./harnessMarks";
import { MetaLine } from "./ui/app-page";
import { Button } from "./ui/button";
import { PaneState } from "./ui/pane";
import { Skeleton, SkeletonRegion } from "@/components/ui/skeleton";

/** What core offered for a write: the exact call the sheet shows. */
type Offer = {
  token: string;
  tool: string;
  server: string;
  harness: string;
  account?: string | null;
  cwd?: string | null;
  argumentsJson: string;
  arguments: Record<string, unknown>;
};

/**
 * The card's one write, from the moment the view asks for it until the
 * view's call has settled. It is taken before the offer is awaited, so a
 * second write can never slip in while the first is still being offered.
 */
type Slot = {
  /** Settle the view's call. Only the first settlement counts. */
  resolve: (result: CallToolResult) => void;
  reject: (error: Error) => void;
  /** Set once core has offered the write. */
  offer?: Offer;
  /** The approved call is on its way: it may run even if the card closes. */
  sending: boolean;
};

const asToolResult = (value: unknown): CallToolResult => {
  if (!value || typeof value !== "object" || !("content" in value) || !Array.isArray((value as { content: unknown }).content)) {
    throw new Error("Invalid MCP result");
  }
  return value as CallToolResult;
};

/** The view's call rejects with the host's error, not a display string. */
const asError = (reason: unknown): Error => reason instanceof Error ? reason : new Error(errorMessage(reason)); // raw-error: goes back to the app's own view as its call's error, never shown by Bridge

/** A promise's settle pair that ignores everything after the first call. */
function settleOnce(resolve: (result: CallToolResult) => void, reject: (error: Error) => void): Pick<Slot, "resolve" | "reject"> {
  let settled = false;
  return {
    resolve: result => { if (!settled) { settled = true; resolve(result); } },
    reject: error => { if (!settled) { settled = true; reject(error); } },
  };
}

export const WRITE_WAITING = "Another action is waiting for approval";
export const WRITE_DECLINED = "The person declined this action";
export const CLOSED_BEFORE_SENT = "The app was closed before the action was sent";
export const CLOSED_WHILE_SENDING = "The app was closed while the action was being sent, so it may have gone through";

/**
 * A locked personal app, opened in a chat or (with no `sessionId`) by the
 * person in its own pane. Reads answer at once; a write returns the exact
 * canonical JSON it would send, shown in the sheet, and runs only when the
 * person sends it. One write waits at a time.
 */
export function PersonalAppOpenCard({ sessionId, openId, contentHash, readOnly, onExpired }: {
  sessionId?: string;
  openId: string;
  contentHash: string;
  readOnly: boolean;
  /** The pane's way to make a fresh open when this one cannot be read. It
   *  answers whether it did; the pane does that once on its own. */
  onExpired?: (manual: boolean) => boolean;
}) {
  const [app, setApp] = useState<PersonalAppOpen>();
  const [error, setError] = useState("");
  // Each Try again reads the open afresh.
  const [attempt, setAttempt] = useState(0);
  const expired = useLatest(onExpired);
  const navigation = useAppNavigation();
  const [pending, setPending] = useState<Offer>();
  const [busy, setBusy] = useState(false);
  const slot = useRef<Slot | null>(null);
  const actions = useContext(FrameActionsContext);
  const dark = useDarkTheme();
  // Every call the view waits on, a write in the sheet included, holds the
  // frame: it stays mounted wherever the card scrolls until the call settles.
  const [ref, live, hold] = useRetainedFrame<HTMLDivElement>();
  const [height, setHeight] = useState(320);
  const [isolated, setIsolated] = useState<boolean>();
  useEffect(() => {
    let current = true;
    void bridgeApi.isolateAppPreviews().then(value => value === true, () => false).then(value => { if (current) setIsolated(value); });
    return () => { current = false; };
  }, []);
  useEffect(() => {
    let current = true;
    void bridgeApi.getPersonalAppOpen({ sessionId, openId, contentHash }).then(value => { if (current) { setApp(value); setError(""); } }, reason => {
      if (!current) return;
      // An open that expired is made again once, without asking.
      if (expired.current?.(false)) return;
      setError(friendlyError(reason, "Couldn't open this app."));
    });
    return () => { current = false; };
  }, [sessionId, openId, contentHash, attempt, expired]);
  // Reading the open again never repeats a call: a write that was waiting
  // settled as closed when it failed, and nothing is retried for it.
  const again = () => {
    if (expired.current?.(true)) return;
    setError("");
    setAttempt(count => count + 1);
  };
  const retry = <Button size={sessionId ? "xs" : "default"} variant="outline" onClick={again}><RotateCcw aria-hidden="true" />Try again</Button>;
  // A card that goes away settles the view's waiting call instead of leaving it hanging.
  useEffect(() => () => {
    const held = slot.current;
    slot.current = null;
    held?.reject(new Error(held.sending ? CLOSED_WHILE_SENDING : CLOSED_BEFORE_SENT));
  }, []);

  /** Free the slot if `held` still has it. False when it was already settled. */
  const release = (held: Slot) => {
    if (slot.current !== held) return false;
    slot.current = null;
    if (held.offer) setPending(undefined);
    return true;
  };

  if (!app) return error
    ? !sessionId
      ? <div ref={ref}><PaneState icon={CircleAlert} role="alert" title="This app couldn't open" action={retry}>{error}</PaneState></div>
      : <div ref={ref} role="alert" className="space-y-2 rounded-card border border-dashed border-border px-4 py-3 text-xs text-muted-foreground"><p>{error}</p>{!readOnly && retry}</div>
    : <div ref={ref}><SkeletonRegion label="Loading app"><Skeleton className="h-40 rounded-card" /></SkeletonRegion></div>;

  // A write never runs on its first call: core offers it, the sheet shows the
  // offer, and only Send runs it. Core keeps one offer per open, so the card
  // keeps one write at a time and refuses the rest before they reach core.
  const write = (tool: string, args: Record<string, unknown>) => {
    if (slot.current) return Promise.reject(new Error(WRITE_WAITING));
    return new Promise<CallToolResult>((resolve, reject) => {
      const held: Slot = { ...settleOnce(resolve, reject), sending: false };
      slot.current = held;
      bridgeApi.callPersonalAppTool({ sessionId, openId, contentHash, tool, arguments: args }).then(answer => {
        // The card closed, and the call was settled then.
        if (slot.current !== held) return;
        if (answer.kind === "approvalRequired") {
          held.offer = { ...answer, arguments: args };
          setPending(held.offer);
          return;
        }
        release(held);
        try { held.resolve(asToolResult(answer.result)); } catch (reason) { held.reject(asError(reason)); }
      }, reason => { if (release(held)) held.reject(asError(reason)); });
    });
  };

  const run = async (tool: string, args: Record<string, unknown>): Promise<CallToolResult> => {
    if (readOnly) throw new Error("Live tools are unavailable in history");
    if (app.writes.includes(tool)) return write(tool, args);
    if (app.reads.includes(tool) && isolated !== true) throw new Error(LIVE_READS_UNAVAILABLE);
    const answer = await bridgeApi.callPersonalAppTool({ sessionId, openId, contentHash, tool, arguments: args });
    if (answer.kind === "result") return asToolResult(answer.result);
    throw new Error("Bridge asked to approve a tool this app does not list as a write");
  };
  const callTool = (tool: string, args: Record<string, unknown>) => hold(run(tool, args));

  const approve = async () => {
    const held = slot.current;
    const offer = held?.offer;
    if (!held || !offer || held.sending) return;
    held.sending = true;
    setBusy(true);
    try {
      const answer = await bridgeApi.callPersonalAppTool({ sessionId, openId, contentHash, tool: offer.tool, arguments: offer.arguments, approvalToken: offer.token });
      if (answer.kind !== "result") throw new Error("The action needs approving again");
      held.resolve(asToolResult(answer.result));
    } catch (reason) {
      held.reject(asError(reason));
    } finally {
      setBusy(false);
      release(held);
    }
  };
  const deny = () => {
    const held = slot.current;
    if (!held?.offer || held.sending) return;
    release(held);
    held.reject(new Error(WRITE_DECLINED));
  };

  const view = live && isolated !== undefined ? <McpAppFrame title={app.name} input={(app.prefill ?? {}) as Record<string, unknown>} theme={dark ? "dark" : "light"}
    personalView={{ html: app.viewHtml, resourceUri: `ui://bridge/personal/${app.appId}@${app.contentHash}` }}
    onToolCall={callTool} initialHeight={height} onHeight={setHeight} /> : <div aria-hidden="true" style={{ height }} />;
  // Modal: while a real request waits, nothing behind it can be reached.
  const review = pending && <ConnectorApprovalSheet modal busy={busy} onApprove={() => void approve()} onDeny={deny}
    effect={`${pending.tool} on ${connectionPhrase(pending)}. Send makes this real request. Nothing is sent until you send it.`}
    detail={pending.argumentsJson} />;

  // In its own pane the app is the page: the toolbar has its name and access,
  // so what is left is where it comes from, the approval promise and the view.
  if (!sessionId) return <div ref={ref} data-personal-app-state="open" className="min-w-0 text-foreground">
    <MetaLine><HarnessMark harness={app.harness} size={17} /><span>{[connectionLabel(app.harness), app.server, ...connectionExtras(app), `v${app.version}`].join(" · ")}</span></MetaLine>
    <div className="mt-4 flex items-start gap-3 rounded-control bg-foreground/6 px-4 py-3 text-ui text-foreground/80">
      <ShieldCheck size={18} strokeWidth={1.6} className="shrink-0" aria-hidden="true" />
      <div className="min-w-0 space-y-2 leading-relaxed">
        <p>{app.writes.length ? `This app is live. You'll see the exact request first, and approving it sends a real request to ${app.server}.` : "This app only reads. It has no way to send or change anything."}</p>
        {connectionNote(app.harness) && <p>{connectionNote(app.harness)}</p>}
        {isolated === false && <p>{LIVE_READS_UNAVAILABLE}</p>}
      </div>
    </div>
    {/* The view paints itself with the card color, so it is given the page's. */}
    <div className="mt-6 [--card:var(--background)]">{view}</div>
    {review}
    {navigation && <div className="mt-6"><Button variant="ghost" onClick={() => navigation.startAppChat(editAppRequest({ id: app.appId, name: app.name, version: app.version }), { harness: app.harness, account: app.account, cwd: app.cwd })}><Pencil aria-hidden="true" />Edit in chat</Button></div>}
  </div>;

  return <div ref={ref} data-personal-app-state="open" className="min-w-0 overflow-hidden rounded-card border border-border bg-card text-foreground">
    <div className="flex items-center gap-2.5 border-b border-border px-4 py-3">
      <AppWindow size={16} className="shrink-0 text-muted-foreground" aria-hidden="true" />
      <div className="min-w-0 flex-1"><div className="truncate text-sm font-medium">{app.name}</div><div className="truncate text-xs text-muted-foreground">{[app.server, `via ${connectionLabel(app.harness)}`, ...connectionExtras(app)].join(" · ")}</div></div>
      <span className="rounded-full border border-border px-2 py-0.5 text-xs text-muted-foreground">v{app.version}</span>
    </div>
    <div className="space-y-2 border-b border-border px-4 py-3 text-xs text-muted-foreground">
      <p>{app.intent}</p>
      <p className="flex items-center gap-1.5 text-foreground"><ShieldCheck size={12} aria-hidden="true" />Writes ask first. You see the exact call, and approving it sends a real request.</p>
      {connectionNote(app.harness) && <p>{connectionNote(app.harness)}</p>}
      {readOnly && <p>History. Live tools are disabled.</p>}
      {!readOnly && isolated === false && <p>{LIVE_READS_UNAVAILABLE}</p>}
      <details><summary className="cursor-pointer">Access · {app.reads.length} {app.reads.length === 1 ? "read" : "reads"} · {app.writes.length} {app.writes.length === 1 ? "write" : "writes"}</summary>
        <div className="mt-2 space-y-1 break-words"><p>Reads: {app.reads.join(", ") || "None"}</p><p>Writes: {app.writes.join(", ") || "None"}</p><p>Account: {accountName(app.account)}</p><p>Project: {projectName(app.cwd)}</p><p className="break-all font-mono text-micro">{app.contentHash}</p></div>
      </details>
    </div>
    {view}
    {review}
    <div className="flex items-center gap-2 border-t border-border px-4 py-3">
      <Button size="sm" variant="ghost" disabled={readOnly || !actions?.ask} onClick={() => actions?.ask?.(`Revise the personal app “${app.name}” (app_id: ${app.appId}), starting from version ${app.version}. Keep its current server and tool access unless I ask to change them. `)}><Pencil aria-hidden="true" />Revise</Button>
    </div>
  </div>;
}
