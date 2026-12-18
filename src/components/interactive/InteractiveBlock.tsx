import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Download } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { FRAME_VERSION, relayDocument } from "../../../shared/interactive/frame";
import { styleVariables } from "../../mcp-apps/styleVariables";
import { useLatest } from "../../useLatest";
import { appDocument, isJsonRpc, startAppHost, type AppHooks, type AppHost } from "./appHost";
import { answer, type BlockFile, type BlockStorage, type HostHooks } from "./rpc";
import { widgetDocument, type FrameTheme } from "./widget";

export type BlockFrame = { origin: string } | "local";

export interface SharedConsent {
  given(): boolean;
  remember(): void;
}

interface Props {
  html: string;
  blockId: string;
  frame: BlockFrame;
  storage: BlockStorage;
  consent: SharedConsent | null;
  theme: "light" | "dark";
  save?: (file: BlockFile) => Promise<boolean>;
  app?: AppHooks;
  className?: string;
}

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

function sizeLabel(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function InteractiveBlock(props: Props) {
  const relay = props.frame === "local" ? null : props.frame.origin;
  return <BlockFrameView key={`${relay ?? "local"}\n${props.blockId}\n${props.app ? "app" : "html"}\n${props.app?.view ?? props.html}`} relay={relay} {...props} />;
}

function BlockFrameView({ html, blockId, relay, storage, consent, theme, save = browserSave, app, className }: Props & { relay: string | null }) {
  const iframe = useRef<HTMLIFrameElement>(null);
  const port = useRef<MessagePort | null>(null);
  const [height, setHeight] = useState(120);
  const [failed, setFailed] = useState(false);
  const [started, setStarted] = useState(false);
  const [asking, setAsking] = useState(false);
  const [offer, setOffer] = useState<BlockFile | null>(null);
  const consentWaiters = useRef<((ok: boolean) => void)[]>([]);
  const offerWaiter = useRef<((saved: boolean) => void) | null>(null);
  const latest = useLatest({ storage, consent, theme, save, app });
  const appHost = useRef<AppHost | null>(null);
  const isApp = app !== undefined;
  const view = app?.view ?? html;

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

  useLayoutEffect(() => {
    const node = iframe.current;
    if (!node) return undefined;
    const channel = new MessageChannel();
    let sent = false;
    let live = true;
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
          offerWaiter.current?.(false);
          offerWaiter.current = resolve;
          setOffer(file);
        }),
      resize: setHeight,
    };
    const initial: FrameTheme = { theme: latest.current.theme, variables: styleVariables(node) };
    const hostReady: Promise<AppHost | null> | null = isApp
      ? startAppHost({
          post: message => { if (live) channel.port1.postMessage(message); },
          theme: initial,
          hooks: () => latest.current.app as AppHooks,
          resize: setHeight,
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
      if (live) setFailed(true);
    });
    channel.port1.onmessage = event => {
      if (isJsonRpc(event.data)) {
        if (isApp) appHost.current?.deliver(event.data);
        else {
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
      const start = (host: AppHost | null) => {
        if (!live || (isApp && !host)) return;
        clearTimeout(timer);
        const now: FrameTheme = { theme: latest.current.theme, variables: styleVariables(node) };
        const document = isApp ? appDocument(view, now) : widgetDocument(view, now);
        target.postMessage({ type: "bridge-frame-init", v: FRAME_VERSION, html: document, title: `Interactive block ${blockId}`, theme: now.theme }, "*", [channel.port2]);
        port.current = channel.port1;
        setStarted(true);
      };
      if (!isApp) start(null);
      else void hostReady?.then(start, () => undefined);
    };
    window.addEventListener("message", onReady);
    timer = setTimeout(() => {
      if (!sent) setFailed(true);
    }, START_TIMEOUT_MS);
    if (relay === null) node.srcdoc = relayDocument([window.location.origin]);
    else node.src = `${relay}/frame/v${FRAME_VERSION}`;
    return () => {
      live = false;
      window.removeEventListener("message", onReady);
      clearTimeout(timer);
      channel.port1.onmessage = null;
      channel.port1.close();
      port.current = null;
      appHost.current?.close();
      appHost.current = null;
      offerWaiter.current?.(false);
      offerWaiter.current = null;
      for (const resolve of consentWaiters.current) resolve(false);
      consentWaiters.current = [];
    };
  }, [view, isApp, blockId, relay, latest]);

  useEffect(() => {
    const next: FrameTheme = { theme, variables: styleVariables(iframe.current) };
    port.current?.postMessage({ bridge: 1, type: "theme", theme: next });
    appHost.current?.setTheme(next);
  }, [theme]);

  return (
    <div className={cn("my-3", className)} data-interactive-block={blockId}>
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
          className={cn("block w-full rounded-md border-0 bg-transparent", theme === "dark" ? "[color-scheme:dark]" : "[color-scheme:light]", !started && "invisible")}
          style={{ height }}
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
    </div>
  );
}
