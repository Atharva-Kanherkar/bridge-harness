/**
 * A call to Bridge's `html_render` tool, as the transcript shows it.
 *
 * Shown: the agent's page in a sandboxed frame on the chat background, fitted
 * to the height the page reports, with Expand on hover. Still being written:
 * a quiet placeholder. Refused: one quiet line the reader can open for the
 * reasons, never an empty frame. The model usually fixes a refusal on its
 * next call, which then shows as a page of its own.
 *
 * The frame is `sandbox="allow-scripts"` without `allow-same-origin`, so the
 * page has an opaque origin and cannot reach Bridge; its CSP (injected ahead
 * of its markup) allows https CDNs and nothing on plain http. It talks to the
 * host only through the messages `src/html-render/page.ts` reads, and only
 * messages from its own window count.
 */

import { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ChartColumn, ChevronRight, Maximize2, Minimize2, Minus, Plus } from "lucide-react";
import { Dialog, DialogPopup } from "@/components/ui/dialog";
import { BlockAction } from "@/components/ui/block-action";
import { Tip } from "@/components/ui/tooltip";
import { RowButton } from "@/components/ui/row";
import { cn } from "@/lib/utils";
import type { ConversationItem } from "../conversation";
import { FrameActionsContext } from "../mcp-apps/frameActions";
import { useNearViewport } from "../mcp-apps/McpAppFrame";
import { frameHeight, pageDocument, readContentHeight, readEscape, readImageRequest, readLinkRequest, renderTheme, themeMessage, type ImageRequest } from "../html-render/page";
import { htmlRenderInput, htmlRenderRefusal, htmlRenderState, htmlRenderTitle } from "../transcript/htmlRender";
import { useAppearance } from "../appearance";
import { useLatest } from "../useLatest";

export const ZOOM_MIN = 50;
export const ZOOM_MAX = 200;
export const ZOOM_STEP = 25;

/** How long a page shown before may take to draw itself again, on screen: a
 *  browser may pause a page that is not. Until then a height under the one it
 *  had is a page still loading, not a shorter page. */
const REDRAW_MS = 1500;
const MAX_REMEMBERED = 200;

/** Where a mounted page is in drawing itself. */
interface Redraw {
  /** Drawn: any height it reports is its height. */
  done: boolean;
  /** Has reported a height since it was mounted. */
  reported: boolean;
  onScreen: boolean;
  /** The last height it reported, when under the one it had. */
  shorter?: number;
  timer?: ReturnType<typeof setTimeout>;
}
/** The height each page last reported, so a remounted frame opens at it. */
const rememberedHeights = new Map<string, number>();

function remember(key: string, height: number) {
  rememberedHeights.delete(key);
  rememberedHeights.set(key, height);
  if (rememberedHeights.size > MAX_REMEMBERED) {
    const oldest = rememberedHeights.keys().next().value;
    if (oldest !== undefined) rememberedHeights.delete(oldest);
  }
}

interface FrameProps {
  html: string;
  title: string;
  className?: string;
  /** Reported by the page itself; the caller sizes the frame from it. */
  onContentHeight?: (height: number) => void;
  /** An Escape the page did not use, from inside the frame. */
  onEscape?: () => void;
  focusOnLoad?: boolean;
}

/** The sandboxed page. Theme changes are posted to it, never reloaded. */
export function HtmlRenderFrame({ html, title, className, onContentHeight, onEscape, focusOnLoad = false }: FrameProps) {
  const frame = useRef<HTMLIFrameElement>(null);
  // Two themes can both be dark, so the page is told on every change of color.
  const colors = useAppearance();
  const dark = colors.startsWith("dark");
  const appearance = dark ? "dark" : "light";
  const actions = useContext(FrameActionsContext);
  const [srcDoc] = useState(() => pageDocument(html, renderTheme(appearance)));
  const [image, setImage] = useState<ImageRequest | null>(null);
  const latest = useLatest({ onContentHeight, onEscape, actions });

  const postTheme = () => {
    const node = frame.current;
    node?.contentWindow?.postMessage(themeMessage(renderTheme(appearance, node)), "*");
  };
  useEffect(() => {
    const node = frame.current;
    node?.contentWindow?.postMessage(themeMessage(renderTheme(appearance, node)), "*");
  }, [appearance, colors]);

  // At commit, not after paint: a fast page posts its height before effects run.
  useLayoutEffect(() => {
    const node = frame.current;
    if (!node) return;
    const view = node.ownerDocument.defaultView ?? window;
    const onMessage = (event: MessageEvent) => {
      if (!node.contentWindow || event.source !== node.contentWindow) return;
      const height = readContentHeight(event.data);
      if (height !== undefined) {
        latest.current.onContentHeight?.(height);
        return;
      }
      if (readEscape(event.data)) {
        latest.current.onEscape?.();
        return;
      }
      // A page can post at any time; links and images need the reader to be
      // in this frame. Focus, not user activation: WebKit does not carry a
      // click in a cross-origin frame up to the host's activation.
      if (node.ownerDocument.activeElement !== node) return;
      const url = readLinkRequest(event.data);
      if (url !== undefined) {
        latest.current.actions?.open?.(url);
        return;
      }
      const request = readImageRequest(event.data);
      if (request !== undefined) setImage(request);
    };
    view.addEventListener("message", onMessage);
    return () => view.removeEventListener("message", onMessage);
  }, [latest]);

  return (
    <>
      <iframe
        ref={frame}
        title={title}
        sandbox="allow-scripts"
        referrerPolicy="no-referrer"
        srcDoc={srcDoc}
        data-html-render=""
        onLoad={() => {
          // Covers a theme change that landed while the page was loading, and
          // a scoped look whose tokens differ from the document's.
          postTheme();
          if (focusOnLoad) frame.current?.contentWindow?.focus();
        }}
        className={cn("block w-full border-0 bg-transparent", dark ? "[color-scheme:dark]" : "[color-scheme:light]", className)}
      />
      {image && (
        <Dialog open onOpenChange={next => { if (!next) setImage(null); }}>
          <DialogPopup showCloseButton aria-label={image.name} className="w-auto max-w-[calc(100vw-4rem)] overflow-hidden">
            <div className="p-2">
              <img src={image.src} alt={image.name} className="max-h-[84dvh] max-w-full object-contain" />
            </div>
          </DialogPopup>
        </Dialog>
      )}
    </>
  );
}

/** One step on the zoom ladder, clamped so the controls never dead-end. */
export function nextZoom(current: number, direction: "in" | "out"): number {
  const delta = direction === "in" ? ZOOM_STEP : -ZOOM_STEP;
  return Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, current + delta));
}

function FullScreen({ html, title, agentHeight, onClose }: { html: string; title: string; agentHeight?: number; onClose: () => void }) {
  const [zoom, setZoom] = useState(100);
  const [contentHeight, setContentHeight] = useState<number>();
  return (
    <Dialog open onOpenChange={next => { if (!next) onClose(); }}>
      <DialogPopup showCloseButton={false} aria-label={`${title}, full screen`} className="max-h-[88dvh] w-[min(92vw,1176px)] max-w-[calc(100vw-4rem)] overflow-hidden">
        <div className="code-block-header">
          <span className="min-w-0 truncate text-meta text-muted-foreground">{title}</span>
          <div className="flex items-center gap-0.5">
            <Tip label="Zoom out"><BlockAction onClick={() => setZoom(current => nextZoom(current, "out"))} disabled={zoom <= ZOOM_MIN} aria-label="Zoom out">
              <Minus size={12} aria-hidden="true" />
            </BlockAction></Tip>
            <Tip label="Reset zoom"><BlockAction onClick={() => setZoom(100)} aria-label="Reset zoom">
              <span className="min-w-[3.4em] text-center tabular-nums" aria-live="polite">{zoom}%</span>
            </BlockAction></Tip>
            <Tip label="Zoom in"><BlockAction onClick={() => setZoom(current => nextZoom(current, "in"))} disabled={zoom >= ZOOM_MAX} aria-label="Zoom in">
              <Plus size={12} aria-hidden="true" />
            </BlockAction></Tip>
            <Tip label="Exit full screen" shortcut="Esc"><BlockAction onClick={onClose} aria-label="Exit full screen">
              <Minimize2 size={12} aria-hidden="true" />
              Close
            </BlockAction></Tip>
          </div>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain bg-background p-4">
          {/* Zoom divides the page's layout width, so the page reflows to the
              dialog at every level and only the dialog scrolls. */}
          <div data-html-render-zoom={zoom} style={{ zoom: zoom / 100, height: frameHeight(agentHeight, contentHeight) }}>
            <HtmlRenderFrame html={html} title={title} className="h-full" onContentHeight={setContentHeight} onEscape={onClose} focusOnLoad />
          </div>
        </div>
      </DialogPopup>
    </Dialog>
  );
}

function ShownPage({ id, html, title, agentHeight }: { id: string; html: string; title: string; agentHeight?: number }) {
  const [contentHeight, setContentHeight] = useState(() => rememberedHeights.get(id));
  const [expanded, setExpanded] = useState(false);
  const [ref, near] = useNearViewport<HTMLDivElement>();
  const height = frameHeight(agentHeight, contentHeight);
  const redraw = useRef<Redraw>({ done: contentHeight === undefined, reported: false, onScreen: false });
  const apply = useCallback((next: number) => { remember(id, next); setContentHeight(next); }, [id]);
  /** Count the time to draw only while the page is on screen, from its first report. */
  const count = useCallback(() => {
    const page = redraw.current;
    clearTimeout(page.timer);
    if (page.done || !page.reported || !page.onScreen) return;
    page.timer = setTimeout(() => {
      page.done = true;
      if (page.shorter !== undefined) apply(page.shorter);
      page.shorter = undefined;
    }, REDRAW_MS);
  }, [apply]);
  useEffect(() => {
    const node = ref.current;
    if (!near || !node) return;
    const show = (onScreen: boolean) => { redraw.current.onScreen = onScreen; count(); };
    let observer: IntersectionObserver | undefined;
    if (typeof IntersectionObserver === "undefined") show(true);
    else {
      observer = new IntersectionObserver(entries => show(entries[entries.length - 1].isIntersecting));
      observer.observe(node);
    }
    return () => {
      observer?.disconnect();
      clearTimeout(redraw.current.timer);
      // The page goes with its frame: the next one draws from the start.
      redraw.current = { done: false, reported: false, onScreen: false };
    };
  }, [near, ref, count]);
  const fit = (next: number) => {
    const page = redraw.current;
    const held = !page.done && contentHeight !== undefined && next < contentHeight;
    page.shorter = held ? next : undefined;
    if (!held) apply(next);
    if (page.reported) return;
    page.reported = true;
    count();
  };
  return (
    <div ref={ref} data-html-render-state="shown" className="rich-block min-w-0" style={{ height }}>
      {near
        ? <HtmlRenderFrame html={html} title={title} className="h-full" onContentHeight={fit} />
        : <div aria-hidden="true" className="h-full" />}
      <div className="rich-block-actions">
        <Tip label="Open full screen"><BlockAction floating onClick={() => setExpanded(true)} aria-label="Open full screen">
          <Maximize2 size={12} aria-hidden="true" />
          Expand
        </BlockAction></Tip>
      </div>
      {expanded && <FullScreen html={html} title={title} agentHeight={agentHeight} onClose={() => setExpanded(false)} />}
    </div>
  );
}

function Placeholder({ title }: { title?: string }) {
  return (
    <div data-html-render-state="writing" className="rounded-card border border-dashed border-border px-4 py-3 text-meta text-muted-foreground">
      <span>Drawing{title ? ` “${title}”` : " a visual"}…</span>
    </div>
  );
}

function QuietRow({ label, detail, state }: { label: string; detail?: string; state: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div data-html-render-state={state} className="min-w-0 text-meta text-muted-foreground">
      <RowButton size="sm" tone="muted" className="w-auto" aria-expanded={detail ? open : undefined} disabled={!detail} onClick={() => setOpen(!open)}>
        <ChartColumn size={13} aria-hidden="true" />
        <span>{label}</span>
        {detail && <ChevronRight size={12} className={cn("transition-transform", open && "rotate-90")} aria-hidden="true" />}
      </RowButton>
      {open && detail && <pre className="ml-6 mt-1 max-h-60 overflow-auto whitespace-pre-wrap rounded-lg bg-code p-3 font-mono text-caption leading-relaxed">{detail}</pre>}
    </div>
  );
}

export function HtmlRenderCall({ item, turnActive }: { item: ConversationItem; turnActive: boolean }) {
  const state = htmlRenderState(item);
  if (state === "refused") {
    return <QuietRow state="refused" label="Visual not shown: the tool sent its reasons back to the model" detail={htmlRenderRefusal(item)} />;
  }
  if (state === "writing") {
    if (turnActive) return <Placeholder title={htmlRenderTitle(item)} />;
    return <QuietRow state="unfinished" label="Visual not finished: the turn ended before it was shown" />;
  }
  const input = htmlRenderInput(item);
  if (!input) return <QuietRow state="unreadable" label="Visual could not be shown: the call carried no page" />;
  return <ShownPage key={item.key} id={item.key} html={input.html} title={input.title} agentHeight={input.height} />;
}
