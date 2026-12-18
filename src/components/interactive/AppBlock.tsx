/**
 * A personal-app block (A9): the app's view in the interactive block frame,
 * under a header that says what it is, what it can reach and where its data
 * comes from. Three surfaces use it: the author's page in Bridge (their own
 * locked app, live), a shared page read in Bridge (the published app, live
 * only through the reader's own approved connection) and the web viewer (the
 * published app on the author's kept reads, if they chose to keep any).
 *
 * Every write waits for the reader: the call that would send it comes back
 * as an offer, the sheet shows its exact JSON, and only Send runs it.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AppWindow } from "lucide-react";
import type { CallToolResult } from "@modelcontextprotocol/client";
import type { PersonalAppCallResult } from "../../protocol/generated/protocol";
import { ConnectorApprovalSheet } from "../ConnectorApprovalSheet";
import { useLatest } from "../../useLatest";
import { connectionPhrase } from "../personalAppShared";
import { CONNECTORS_BRIDGE_ONLY, type AppHooks } from "./appHost";
import { InteractiveBlock, type BlockFrame } from "./InteractiveBlock";
import { BlockError, type BlockStorage } from "./rpc";

/** What the header says about the app. */
export interface AppBlockInfo {
  name: string;
  intent: string;
  server: string;
  reads: readonly string[];
  writes: readonly string[];
}

/** Sends one call; a write first answers `approvalRequired`. */
export type LiveSend = (tool: string, args: Record<string, unknown>, approvalToken?: string) => Promise<PersonalAppCallResult>;

export const WRITE_WAITING = "Another action is waiting for approval";
export const NO_SHARED_STORAGE = "An app block keeps personal state only";

/**
 * An app block's storage: `personal` only, on every surface. Its view can
 * read the reader's connectors, so it gets no place others can see to write
 * what it read; HTML blocks keep `shared`.
 */
export function personalOnly(storage: BlockStorage): BlockStorage {
  const refuse = () => Promise.reject(new BlockError("storage_unavailable", NO_SHARED_STORAGE));
  return {
    get: (scope, key) => (scope === "personal" ? storage.get(scope, key) : refuse()),
    set: (scope, key, value, ifRev) => (scope === "personal" ? storage.set(scope, key, value, ifRev) : refuse()),
    delete: (scope, key, ifRev) => (scope === "personal" ? storage.delete(scope, key, ifRev) : refuse()),
    list: (scope, options) => (scope === "personal" ? storage.list(scope, options) : refuse()),
  };
}
export const WRITE_DECLINED = "The person declined this action";
export const CLOSED_BEFORE_SENT = "The block was closed before the action was sent";
export const CLOSED_WHILE_SENDING = "The block was closed while the action was being sent, so it may have gone through";
export const NOT_A_WRITE = "Bridge asked to approve a tool this app does not list as a write";

type Offer = Extract<PersonalAppCallResult, { kind: "approvalRequired" }> & { args: Record<string, unknown> };
/**
 * The block's one write, from the moment the view asks for it until the
 * view's call settles. It is taken before core is asked, so a second write
 * can never slip in while the first is still being offered: core keeps one
 * offer per open, and a second would replace the first's token.
 */
type Waiting = { offer: Offer | null; resolve: (result: CallToolResult) => void; reject: (error: Error) => void; sending: boolean };

function toolResult(value: unknown): CallToolResult {
  if (!value || typeof value !== "object" || !Array.isArray((value as { content?: unknown }).content)) throw new Error("Invalid MCP result"); // raw-error: the view's own call error
  return value as CallToolResult;
}

const asError = (reason: unknown) => (reason instanceof Error ? reason : new Error(String(reason))); // raw-error: goes back to the block's view as its call's error, never shown by Bridge

/** A settle pair that ignores everything after its first call. */
function settleOnce(resolve: (result: CallToolResult) => void, reject: (error: Error) => void): Pick<Waiting, "resolve" | "reject"> {
  let settled = false;
  return {
    resolve: result => { if (!settled) { settled = true; resolve(result); } },
    reject: error => { if (!settled) { settled = true; reject(error); } },
  };
}

/**
 * The view's `tools/call` over `send`, holding one write at a time for the
 * reader. `writes` are the block's write tools: anything else is a read,
 * which runs even while a write waits.
 */
export function useLiveTools(send: LiveSend | null, writes: readonly string[]) {
  const [offer, setOffer] = useState<Offer | null>(null);
  const [busy, setBusy] = useState(false);
  const waiting = useRef<Waiting | null>(null);
  const writeTools = useLatest(writes);
  useEffect(
    () => () => {
      const held = waiting.current;
      waiting.current = null;
      held?.reject(new Error(held.sending ? CLOSED_WHILE_SENDING : CLOSED_BEFORE_SENT));
    },
    [],
  );
  /** Free the slot if `held` still has it. False when it was already settled. */
  const release = useCallback((held: Waiting) => {
    if (waiting.current !== held) return false;
    waiting.current = null;
    setOffer(null);
    return true;
  }, []);
  const callTool = useCallback(
    async (tool: string, args: Record<string, unknown>): Promise<CallToolResult> => {
      if (!send) throw new Error(CONNECTORS_BRIDGE_ONLY); // raw-error: the view's own call error, a fixed code
      if (!writeTools.current.includes(tool)) {
        const answer = await send(tool, args);
        if (answer.kind === "result") return toolResult(answer.result);
        throw new Error(NOT_A_WRITE); // raw-error: the view's own call error
      }
      if (waiting.current) throw new Error(WRITE_WAITING);
      return new Promise<CallToolResult>((resolve, reject) => {
        const held: Waiting = { offer: null, ...settleOnce(resolve, reject), sending: false };
        waiting.current = held;
        send(tool, args).then(
          answer => {
            // The block closed, and the call was settled then.
            if (waiting.current !== held) return;
            if (answer.kind === "approvalRequired") {
              held.offer = { ...answer, args };
              setOffer(held.offer);
              return;
            }
            release(held);
            try {
              held.resolve(toolResult(answer.result));
            } catch (reason) {
              held.reject(asError(reason));
            }
          },
          reason => {
            if (release(held)) held.reject(asError(reason));
          },
        );
      });
    },
    [send, writeTools, release],
  );
  const approve = async () => {
    const held = waiting.current;
    if (!held?.offer || held.sending || !send) return;
    held.sending = true;
    setBusy(true);
    try {
      const answer = await send(held.offer.tool, held.offer.args, held.offer.token);
      if (answer.kind !== "result") throw new Error("The action needs approving again"); // raw-error: the view's own call error
      held.resolve(toolResult(answer.result));
    } catch (reason) {
      held.reject(asError(reason));
    } finally {
      if (release(held)) setBusy(false);
    }
  };
  const deny = () => {
    const held = waiting.current;
    if (!held?.offer || held.sending) return;
    release(held);
    held.reject(new Error(WRITE_DECLINED));
  };
  const review = offer && (
    <ConnectorApprovalSheet
      modal
      busy={busy}
      onApprove={() => void approve()}
      onDeny={deny}
      effect={`${offer.tool} on ${connectionPhrase(offer)}. Send makes this real request. Nothing is sent until you send it.`}
      detail={offer.argumentsJson}
    />
  );
  return { callTool, review };
}

const counted = (count: number, word: string) => `${count} ${count === 1 ? word : `${word}s`}`;

/** "Dec 18, 2026, 3:04 PM", in the reader's own locale and zone. */
export function asOf(at: string): string {
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return at;
  return date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

interface Props {
  info: AppBlockInfo;
  view: string;
  blockId: string;
  frame: BlockFrame;
  /** The surface's block storage; the block reaches its `personal` scope only. */
  storage: BlockStorage;
  theme: "light" | "dark";
  callTool: AppHooks["callTool"];
  /** The tool input the view gets: none, as in the app's own pane, on every surface, so the author's kept reads match what readers' views ask for. */
  input?: Record<string, unknown>;
  /** When the data shown is the author's kept reads, their time. */
  snapshotAt?: string | null;
  /** A line under the header: why data is or is not live. */
  status?: React.ReactNode;
  /** Controls beside the header, such as the author's snapshot choice. */
  actions?: React.ReactNode;
  /** The write sheet, when the data is live. */
  review?: React.ReactNode;
}

export function AppBlockView({ info, view, blockId, frame, storage, theme, callTool, input, snapshotAt, status, actions, review }: Props) {
  const latest = useLatest(callTool);
  const personal = useMemo(() => personalOnly(storage), [storage]);
  // The frame keeps one host for the view; calls always reach the newest caller.
  const app = useMemo<AppHooks>(() => ({ view, input: input ?? {}, callTool: (tool, args) => latest.current(tool, args) }), [view, input, latest]);
  return (
    <div className="my-3 overflow-hidden rounded-md border border-border" data-app-block={blockId}>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-border px-3 py-2">
        <AppWindow aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="min-w-0 truncate text-ui font-medium text-foreground">{info.name}</span>
        <span className="min-w-0 truncate text-meta text-muted-foreground">
          {info.server} · {counted(info.reads.length, "read")}, {counted(info.writes.length, "write")}
        </span>
        <span className="flex-1" />
        {snapshotAt && (
          <span className="rounded-full border border-border px-2 py-0.5 text-meta text-muted-foreground" data-app-snapshot-at={snapshotAt}>
            As of {asOf(snapshotAt)}
          </span>
        )}
        {actions}
      </div>
      {status && <div className="border-b border-border px-3 py-2 text-meta text-muted-foreground">{status}</div>}
      {/* No `shared` scope, so nothing to ask consent for. */}
      <InteractiveBlock html={view} blockId={blockId} frame={frame} storage={personal} consent={null} theme={theme} app={app} className="my-0" />
      {review}
    </div>
  );
}
