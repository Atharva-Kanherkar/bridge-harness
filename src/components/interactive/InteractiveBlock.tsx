/**
 * An HTML block that runs (A9, `docs/artifacts.md` D10).
 *
 * The block's frame has `sandbox="allow-scripts"` and nothing else: an
 * opaque origin with no cookies, storage or parent page. It holds the relay
 * (`shared/interactive/frame.ts`): on the web, the `bridge-sandbox` Worker's
 * `/frame/v1`, whose policy is a response header; in Bridge, the same relay
 * as a srcdoc document with the policy as a meta tag.
 *
 * The host listens on `window` for one thing only: the relay's `ready`,
 * from this frame's own window. It answers once, with the block's document
 * and one end of a `MessageChannel`, and stops listening. From then on every
 * request comes on its port, so another frame on the page cannot speak for
 * the block. `rpc.ts` checks and answers each request.
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Check, Copy, Download, Pause, TriangleAlert } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { FRAME_VERSION, HTML_FRAME_PATH, HTML_POLICY, relayDocument } from "../../../shared/interactive/frame";
import { styleVariables } from "../../mcp-apps/styleVariables";
import { useLatest } from "../../useLatest";
import { useAppearance } from "../../appearance";
import { appDocument, isJsonRpc, startAppHost, type AppHooks, type AppHost } from "./appHost";
import { answer, problemLine, type BlockFile, type BlockStorage, type HostHooks } from "./rpc";
import { withBlockImages, type BlockImages } from "./blockImages";
import { blockVariables, widgetDocument, type FrameTheme } from "./widget";
import { blockGuard, guardKey as digestKey, pauseReason, type BlockRun, type PauseReason } from "./guard";

/** Where the relay comes from: the sandbox Worker's origin, or Bridge's srcdoc shell. */
export type BlockFrame = { origin: string } | "local";

/** Whether this reader already agreed to share on this block, kept per surface. */
export interface SharedConsent {
  given(): boolean;
  remember(): void;
}

/** Sends a broken block to the chat that can repair it, and resolves to that chat's name. */
export interface BlockFix {
  send(problem: string): Promise<string>;
}

interface Props {
  html: string;
  blockId: string;
  frame: BlockFrame;
  storage: BlockStorage;
  /** Asked before the first `shared` write; null when nobody needs asking (the owner). */
  consent: SharedConsent | null;
  theme: "light" | "dark";
  /** Saves a file the block offered; the browser's download by default. */
  save?: (file: BlockFile) => Promise<boolean>;
  /** An app block's view and its MCP Apps host; absent for an HTML block, which can never call a tool. */
  app?: AppHooks;
  /** The page's images, for an HTML block that names one. */
  images?: BlockImages;
  /** Page mode (A15): the block fills its box, here a page's reading area,
   *  and the height it reports is ignored. */
  fill?: boolean;
  /** The page comes from outside the reader's organization: the block opens
   *  paused until the reader runs it, once per content (A15). */
  outside?: boolean;
  /** Set where a block's errors are worth showing: with someone to send them
   *  to, or null with nobody. Absent, as on the web, the block says nothing. */
  fix?: BlockFix | null;
  className?: string;
}

/** How long the relay has to say it is ready before the block shows it could not start. */
export const START_TIMEOUT_MS = 15_000;

export const SHARE_PROMPT = "Other people with access to this page will see what you save here.";

function browserSave(file: BlockFile): Promise<boolean> {
  const url = URL.createObjectURL(new Blob([file.bytes as BlobPart], { type: file.mime }));
  const link = document.createElement("a");
  link.href = url;
  link.download = file.filename;
  link.rel = "noopener";
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
  return Promise.resolve(true);
}

async function writeClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

function sizeLabel(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

const START_HEIGHT = 120;
const MAX_REMEMBERED = 200;
/** The height each block's content last reported, so reopening it does not jump (A15). */
const rememberedHeights = new Map<string, number>();

/** A short key for a block's content; the content itself can be large. */
export function contentKey(kind: "app" | "html", content: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < content.length; index += 1) {
    hash ^= content.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return `${kind}:${content.length}:${(hash >>> 0).toString(36)}`;
}

/** The height an HTML block's content last reported, for its frame in an export. */
export const rememberedHeight = (html: string): number | undefined => rememberedHeights.get(contentKey("html", html));

function remember(key: string, height: number) {
  rememberedHeights.delete(key);
  rememberedHeights.set(key, height);
  if (rememberedHeights.size > MAX_REMEMBERED) {
    const oldest = rememberedHeights.keys().next().value;
    if (oldest !== undefined) rememberedHeights.delete(oldest);
  }
}

/** For tests: forget every remembered height. */
export function forgetHeights() {
  rememberedHeights.clear();
}

/** How long after it starts the block is pinged; it must answer before its
 *  running marker is cleared. */
export const PING_AFTER_MS = 1_000;

const NO_RUN: BlockRun = { answered: () => undefined, stopped: () => undefined };

/** Runs on screen in this window. A window that hides was responding, so its
 *  runs stop: React's cleanups do not reliably run when the app quits. */
const activeRuns = new Set<BlockRun>();
let listening = false;

function trackRun(run: BlockRun): BlockRun {
  if (!listening && typeof window !== "undefined") {
    listening = true;
    window.addEventListener("pagehide", () => {
      for (const each of [...activeRuns]) each.stopped();
    });
  }
  const tracked: BlockRun = {
    answered: run.answered,
    stopped: () => {
      activeRuns.delete(tracked);
      run.stopped();
    },
  };
  activeRuns.add(tracked);
  return tracked;
}

/** A fresh value a block cannot guess before its ping arrives. */
export function pingNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
}

export const PAUSE_TEXT: Record<PauseReason, string> = {
  froze: "This block was running when Bridge last stopped responding, so it is paused.",
  outside: "This block comes from outside your organization. Run it only if you trust who made it.",
};

export function InteractiveBlock(props: Props) {
  const relay = props.frame === "local" ? null : props.frame.origin;
  const content = props.app?.view ?? props.html;
  const kind = props.app ? "app" : "html";
  // A new document, block or relay is a new frame: nothing carries over.
  // So is one whose page turns out to be from outside the organization.
  const key = `${relay ?? "local"}\n${props.blockId}\n${kind}\n${props.outside ? "outside" : "inside"}\n${content}`;
  const guardKey = useMemo(() => digestKey(kind, content), [kind, content]);
  return <GuardedBlock key={key} relay={relay} guardKey={guardKey} {...props} />;
}

function GuardedBlock(props: Props & { relay: string | null; guardKey: string }) {
  // Content flagged as from outside, such as a duplicated page's block, stays outside.
  const [outside] = useState(() => props.outside === true || blockGuard(props.guardKey).flaggedOutside());
  const [paused, setPaused] = useState(() => pauseReason(blockGuard(props.guardKey), outside, props.relay === null));
  const [source, setSource] = useState(false);
  // An error from outside content is a stranger's text: it never goes to a chat.
  if (paused === null) return <BlockFrameView {...props} fix={outside && props.fix ? null : props.fix} />;
  // Each Run answers the card on screen. Running a block that froze does not
  // okay it as outside content: that warning comes next, if it applies.
  const run = () => {
    const guard = blockGuard(props.guardKey);
    if (paused === "froze") guard.clearRunning();
    else guard.okay();
    setSource(false);
    setPaused(pauseReason(guard, outside, props.relay === null));
  };
  return (
    <div className={cn("my-3 rounded-md border border-border px-3 py-2.5 text-meta", props.className)} data-interactive-block={props.blockId} data-paused={paused}>
      <div className="flex flex-wrap items-center gap-2">
        <Pause aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1 text-muted-foreground">{PAUSE_TEXT[paused]}</span>
        <Button size="compact" variant="outline" aria-expanded={source} onClick={() => setSource(!source)}>
          {source ? "Hide source" : "Show source"}
        </Button>
        <Button size="compact" onClick={run}>
          Run
        </Button>
      </div>
      {source && <pre data-block-source="" className="mt-2 max-h-80 overflow-auto whitespace-pre-wrap rounded-md bg-code p-3 font-mono text-caption leading-relaxed">{props.app?.view ?? props.html}</pre>}
    </div>
  );
}

function BlockFrameView({ html, blockId, relay, guardKey, storage, consent, theme, save = browserSave, app, images, fill = false, fix, className }: Props & { relay: string | null; guardKey: string }) {
  const iframe = useRef<HTMLIFrameElement>(null);
  const port = useRef<MessagePort | null>(null);
  const sizeKey = contentKey(app ? "app" : "html", app?.view ?? html);
  const [height, setHeight] = useState(() => rememberedHeights.get(sizeKey) ?? START_HEIGHT);
  const [failed, setFailed] = useState(false);
  // Hidden until the relay has the theme, so it never paints a backdrop in the wrong scheme.
  const [started, setStarted] = useState(false);
  const [asking, setAsking] = useState(false);
  const [offer, setOffer] = useState<BlockFile | null>(null);
  const [copyOffer, setCopyOffer] = useState<{ text: string; failed: boolean } | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [fixing, setFixing] = useState<{ state: "sending" | "failed" } | { state: "sent"; chat: string } | null>(null);
  const copyWaiter = useRef<((copied: boolean) => void) | null>(null);
  const consentWaiters = useRef<((ok: boolean) => void)[]>([]);
  const offerWaiter = useRef<((saved: boolean) => void) | null>(null);
  const colors = useAppearance();
  const latest = useLatest({ storage, consent, theme, save, app, images });
  const appHost = useRef<AppHost | null>(null);
  const isApp = app !== undefined;
  const view = app?.view ?? html;
  const resize = useCallback((next: number) => {
    remember(sizeKey, next);
    setHeight(next);
  }, [sizeKey]);

  const settleConsent = useCallback((ok: boolean) => {
    if (ok) latest.current.consent?.remember();
    const waiters = consentWaiters.current;
    consentWaiters.current = [];
    setAsking(false);
    for (const resolve of waiters) resolve(ok);
  }, [latest]);

  const settleOffer = useCallback(async (keep: boolean, file: BlockFile | null) => {
    const resolve = offerWaiter.current;
    offerWaiter.current = null;
    setOffer(null);
    let saved = false;
    if (keep && file) saved = await latest.current.save(file).catch(() => false);
    resolve?.(saved);
  }, [latest]);

  const settleCopy = useCallback(async (text: string | null) => {
    const copied = text !== null && await writeClipboard(text);
    if (text !== null && !copied) {
      setCopyOffer({ text, failed: true });
      return;
    }
    copyWaiter.current?.(copied);
    copyWaiter.current = null;
    setCopyOffer(null);
  }, []);

  const sendFix = async () => {
    if (!fix || problem === null) return;
    setFixing({ state: "sending" });
    try {
      setFixing({ state: "sent", chat: await fix.send(problem) });
    } catch {
      setFixing({ state: "failed" });
    }
  };

  useLayoutEffect(() => {
    const node = iframe.current;
    if (!node) return undefined;
    const channel = new MessageChannel();
    let sent = false;
    let live = true;
    // Written before the block can run, cleared once it answers: a marker
    // still here at the next mount means it froze Bridge (A15). Only blocks
    // in Bridge's own relay are guarded: on the web a block runs on another
    // site, in its own process, and cannot freeze the page.
    const run = relay === null ? trackRun(blockGuard(guardKey).start()) : NO_RUN;
    // Only a pong that echoes this ping's nonce counts: a block cannot
    // answer a ping it has not been sent.
    let pending: string | null = null;
    let pingTimer: ReturnType<typeof setTimeout> | undefined;
    // Armed when the block starts, not on a height report, so a 0 px block
    // or one waiting on a library is still asked.
    const armPing = () => {
      pingTimer = setTimeout(() => {
        if (!live) return;
        pending = pingNonce();
        channel.port1.postMessage({ bridge: 1, type: "ping", nonce: pending });
      }, PING_AFTER_MS);
    };
    // A block that cannot start is not running.
    const fail = () => {
      run.stopped();
      if (live) setFailed(true);
    };
    const hooks: HostHooks = {
      get storage() {
        return latest.current.storage;
      },
      confirmShared: () => {
        const gate = latest.current.consent;
        if (!gate || gate.given()) return Promise.resolve(true);
        return new Promise<boolean>(resolve => {
          consentWaiters.current.push(resolve);
          setAsking(true);
        });
      },
      offerDownload: file =>
        new Promise<boolean>(resolve => {
          // One offer at a time: a newer one replaces the one on screen.
          offerWaiter.current?.(false);
          offerWaiter.current = resolve;
          setOffer(file);
        }),
      focused: () => document.hasFocus() && document.activeElement === node,
      copy: async text => {
        if (await writeClipboard(text)) return true;
        // WebKit allows a write only inside a click it saw, and this click was
        // in the sandbox. The reader's click on Copy is one.
        if (!live) return false;
        return new Promise<boolean>(resolve => {
          copyWaiter.current?.(false);
          copyWaiter.current = resolve;
          setCopyOffer({ text, failed: false });
        });
      },
      problem: isApp ? undefined : text => { if (live) setProblem(current => current ?? text); },
      resize,
    };
    const initial: FrameTheme = { theme: latest.current.theme, variables: styleVariables(node) };
    // An app block's host must listen before its view loads; an HTML block has none.
    const hostReady: Promise<AppHost | null> | null = isApp
      ? startAppHost({
          post: message => { if (live) channel.port1.postMessage(message); },
          theme: initial,
          hooks: () => latest.current.app as AppHooks,
          resize,
        }).then(host => {
          if (!live) {
            host.close();
            return null;
          }
          appHost.current = host;
          return host;
        })
      : null;
    hostReady?.catch(() => {
      fail();
    });
    channel.port1.onmessage = event => {
      const pong = event.data as { bridge?: unknown; method?: unknown; params?: { nonce?: unknown } } | null;
      if (pong && pong.bridge === 1 && pong.method === "host.pong") {
        if (pending !== null && pong.params?.nonce === pending) {
          pending = null;
          run.answered();
        }
        return;
      }
      if (isJsonRpc(event.data)) {
        if (isApp) appHost.current?.deliver(event.data);
        else {
          // An HTML block has no MCP host: a request is refused, never run.
          const request = event.data as { id?: unknown; method?: unknown };
          if (live && (typeof request.id === "number" || typeof request.id === "string") && typeof request.method === "string") {
            channel.port1.postMessage({ jsonrpc: "2.0", id: request.id, error: { code: -32601, message: "HTML blocks cannot call tools" } });
          }
        }
        return;
      }
      void answer(event.data, hooks).then(reply => {
        if (reply && live) channel.port1.postMessage(reply);
      });
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onReady = (event: MessageEvent) => {
      if (sent || event.source !== node.contentWindow || !node.contentWindow) return;
      if (relay !== null && event.origin !== "null" && event.origin !== relay) return;
      const data = event.data as { type?: unknown; v?: unknown } | null;
      if (!data || data.type !== "bridge-frame-ready" || data.v !== FRAME_VERSION) return;
      sent = true;
      window.removeEventListener("message", onReady);
      const target = node.contentWindow;
      const start = (host: AppHost | null, content = view) => {
        if (!live || (isApp && !host)) return;
        clearTimeout(timer);
        const now: FrameTheme = { theme: latest.current.theme, variables: blockVariables(node) };
        const document = isApp ? appDocument(view, now) : widgetDocument(content, now, HTML_POLICY);
        // The relay's origin is opaque, so "*"; the port goes to this frame's window only.
        target.postMessage({ type: "bridge-frame-init", v: FRAME_VERSION, html: document, title: `Interactive block ${blockId}`, theme: now.theme }, "*", [channel.port2]);
        port.current = channel.port1;
        setStarted(true);
        armPing();
      };
      // An HTML block starts once its images are in it; an app block once its host listens.
      if (isApp) {
        void hostReady?.then(host => start(host), () => undefined);
        return;
      }
      const pageImages = latest.current.images;
      const filled = pageImages ? withBlockImages(view, pageImages) : null;
      if (filled) void filled.then(content => start(null, content));
      else start(null);
    };
    window.addEventListener("message", onReady);
    timer = setTimeout(() => {
      if (!sent) fail();
    }, START_TIMEOUT_MS);
    // An HTML block's relay allows the library hosts; an app block's does not.
    if (relay === null) node.srcdoc = isApp ? relayDocument([window.location.origin]) : relayDocument([window.location.origin], HTML_POLICY);
    else node.src = isApp ? `${relay}/frame/v${FRAME_VERSION}` : `${relay}${HTML_FRAME_PATH}`;
    return () => {
      live = false;
      clearTimeout(pingTimer);
      // Unmounted, so Bridge was still responding.
      run.stopped();
      window.removeEventListener("message", onReady);
      clearTimeout(timer);
      channel.port1.onmessage = null;
      channel.port1.close();
      port.current = null;
      appHost.current?.close();
      appHost.current = null;
      offerWaiter.current?.(false);
      offerWaiter.current = null;
      copyWaiter.current?.(false);
      copyWaiter.current = null;
      for (const resolve of consentWaiters.current) resolve(false);
      consentWaiters.current = [];
    };
  }, [view, isApp, blockId, relay, latest, resize, guardKey]);

  useEffect(() => {
    port.current?.postMessage({ bridge: 1, type: "theme", theme: { theme, variables: blockVariables(iframe.current) } });
    appHost.current?.setTheme({ theme, variables: styleVariables(iframe.current) });
  }, [theme, colors]);

  return (
    <div className={cn(fill ? "flex h-full flex-col" : "my-3", className)} data-interactive-block={blockId} data-fill={fill ? "" : undefined}>
      {failed ? (
        <p role="status" className="rounded-md border border-border px-3 py-2 text-meta text-muted-foreground">
          This block could not start. Reload the page to try again.
        </p>
      ) : (
        <iframe
          ref={iframe}
          title={`Interactive block ${blockId}`}
          sandbox="allow-scripts"
          referrerPolicy="no-referrer"
          className={cn("block w-full rounded-md border-0 bg-transparent", fill && "h-full min-h-0", theme === "dark" ? "[color-scheme:dark]" : "[color-scheme:light]", !started && "invisible")}
          style={fill ? undefined : { height }}
        />
      )}
      {asking && (
        <div role="alertdialog" aria-label="Share with everyone on this page" className="mt-2 flex flex-wrap items-center gap-2 rounded-md border border-border bg-muted/40 px-3 py-2 text-meta">
          <span className="min-w-0 flex-1">{SHARE_PROMPT}</span>
          <Button size="compact" variant="outline" onClick={() => settleConsent(false)}>
            Cancel
          </Button>
          <Button size="compact" onClick={() => settleConsent(true)}>
            Save for everyone
          </Button>
        </div>
      )}
      {offer && (
        <div role="alertdialog" aria-label="Save a file from this block" className="mt-2 flex flex-wrap items-center gap-2 rounded-md border border-border bg-muted/40 px-3 py-2 text-meta">
          <Download aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1 truncate">
            This block made <span className="font-medium">{offer.filename}</span> ({sizeLabel(offer.bytes.length)}).
          </span>
          <Button size="compact" variant="outline" onClick={() => void settleOffer(false, null)}>
            Dismiss
          </Button>
          <Button size="compact" onClick={() => void settleOffer(true, offer)}>
            Save
          </Button>
        </div>
      )}
      {copyOffer && (
        <div role="alertdialog" aria-label="Copy text from this block" className="mt-2 flex flex-wrap items-center gap-2 rounded-md border border-border bg-muted/40 px-3 py-2 text-meta">
          <Copy aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1 truncate">{copyOffer.failed ? "Couldn't copy it. Try again." : <>Copy “{problemLine(copyOffer.text)}”?</>}</span>
          <Button size="compact" variant="outline" onClick={() => void settleCopy(null)}>
            Dismiss
          </Button>
          <Button size="compact" onClick={() => void settleCopy(copyOffer.text)}>
            Copy
          </Button>
        </div>
      )}
      {fix !== undefined && problem !== null && (
        <div role="status" data-block-problem="" className="mt-2 flex items-center gap-2 text-meta text-muted-foreground">
          {fixing?.state === "sent" ? <Check aria-hidden className="size-3.5 shrink-0" /> : <TriangleAlert aria-hidden className="size-3.5 shrink-0" />}
          <span className="line-clamp-2 min-w-0 flex-1 break-words">
            {fixing?.state === "sent" ? `Sent to ${fixing.chat}.` : fixing?.state === "failed" ? "Couldn't send this error to its chat." : `This block has an error: ${problem}`}
          </span>
          {fix && fixing?.state !== "sent" && (
            <Button size="compact" variant="outline" disabled={fixing?.state === "sending"} onClick={() => void sendFix()}>
              Fix
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
