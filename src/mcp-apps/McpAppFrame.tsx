/**
 * The host half of MCP Apps for Bridge's visual and personal-app previews.
 *
 * The view runs in `<iframe sandbox="allow-scripts">` with no
 * `allow-same-origin`, so it has an opaque origin, and under a CSP injected
 * ahead of its own markup. Personal content additionally sits inside a trusted
 * relay frame: its frame-src policy blocks the inner view's self-navigation.
 * Visuals receive validated data; personal views receive stored, hashed HTML.
 *
 * Messages go through the official ext-apps `AppBridge` over a
 * `PostMessageTransport` that accepts only messages whose source is this
 * frame's window. The bridge connects before the document loads, so the
 * view's `ui/initialize` can never arrive to nobody.
 */

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { RotateCcw } from "lucide-react";
import type { McpUiHostContext } from "@modelcontextprotocol/ext-apps/app-bridge";
import type { CallToolResult } from "@modelcontextprotocol/client";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { personalViewDocument, viewDocument } from "./viewDocument";
import { useRetainedView } from "./retention";
import { useLatest } from "../useLatest";
export { VIEW_CSP, viewDocument } from "./viewDocument";

export type DisplayMode = "inline" | "fullscreen";

export interface FrameActions {
  /** A follow-up the view proposes. Fills the composer; never sends. */
  ask?: (text: string) => void;
  /** A source link the reader clicked. */
  open?: (url: string) => void;
}

/** Bridge's tokens under the MCP Apps standard variable names, read where the
 *  frame sits: a scope such as Mission Control's classic look re-declares
 *  them below <html>. */
export function styleVariables(anchor?: Element | null): Record<string, string> {
  if (typeof document === "undefined") return {};
  const css = getComputedStyle(anchor ?? document.documentElement);
  const read = (name: string) => css.getPropertyValue(name).trim();
  const entries: [string, string][] = [
    ["--color-background-primary", read("--card")],
    ["--color-background-secondary", read("--muted")],
    ["--color-text-primary", read("--foreground")],
    ["--color-text-secondary", read("--muted-foreground")],
    ["--color-border-primary", read("--border")],
    ["--color-ring-primary", read("--ring")],
    ["--font-sans", read("--font-sans")],
    ["--font-mono", read("--font-mono")],
  ];
  return Object.fromEntries(entries.filter(([, value]) => value));
}

function hostContext(theme: "light" | "dark", displayMode: DisplayMode, anchor?: Element | null): McpUiHostContext {
  return {
    theme,
    displayMode,
    availableDisplayModes: ["inline", "fullscreen"],
    platform: "desktop",
    locale: typeof navigator === "undefined" ? "en-US" : navigator.language,
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    // Only the variables Bridge has a token for; the rest stay unset.
    styles: { variables: styleVariables(anchor) as NonNullable<McpUiHostContext["styles"]>["variables"] },
  };
}

interface Props {
  /** The tool input: the `VisualSpec` the model sent. */
  input: Record<string, unknown>;
  theme: "light" | "dark";
  displayMode?: DisplayMode;
  actions?: FrameActions;
  className?: string;
  /** Height to hold before the view reports its own. */
  initialHeight?: number;
  onHeight?: (height: number) => void;
  title: string;
  /** Personal content is always nested under the trusted navigation guard. */
  personalView?: { html: string; resourceUri: string };
  onToolCall?: (tool: string, args: Record<string, unknown>) => Promise<CallToolResult>;
}

type Bridge = {
  setHostContext(context: Record<string, unknown>): void;
  sendToolInput(params: { arguments: Record<string, unknown> }): Promise<void>;
  close(): Promise<void>;
};

/** What the frame loads on first use, and the page reload that clears a
 *  module the browser failed to load. Kept apart so tests can replace them. */
export const frameRuntime = {
  bridge: () => import("@modelcontextprotocol/ext-apps/app-bridge"),
  visual: () => import("./visual/generated/visual.html?raw").then(module => module.default),
  reload: () => window.location.reload(),
};

/** How long loading the host's modules and connecting the bridge may take. */
export const STARTUP_TIMEOUT_MS = 15_000;

/** Why a frame did not start, in the person's terms. */
class StartupError extends Error {
  constructor(message: string, readonly load = false) { super(message); }
}

/** What the card says about a start that failed: a sentence Bridge wrote. */
type Failure = { text: string; load: boolean };

export function McpAppFrame({ input, theme, displayMode = "inline", actions, className, initialHeight = 320, onHeight, title, personalView, onToolCall }: Props) {
  const frame = useRef<HTMLIFrameElement>(null);
  const bridge = useRef<Bridge | null>(null);
  const [height, setHeight] = useState(initialHeight);
  // A start that failed shows why, and each Try again is a fresh frame.
  const [attempt, setAttempt] = useState(0);
  const [failure, setFailure] = useState<Failure | null>(null);
  // Chromium keeps a module that failed to load failed until the page
  // reloads, so a second load failure offers that too. WebKit fetches again.
  const [loadFailures, setLoadFailures] = useState(0);
  const latest = useLatest({ input, theme, displayMode, actions, onHeight, onToolCall });
  // The frame is rebuilt only when the view itself changes, so the effect
  // reads it as plain values rather than as an object made each render.
  const personal = personalView !== undefined;
  const personalHtml = personalView?.html ?? "";
  const personalUri = personalView?.resourceUri;

  useLayoutEffect(() => {
    const node = frame.current;
    if (!node) return;
    let cancelled = false;
    // A bridge made but not yet connected. Whoever ends the start closes it.
    let partial: Bridge | null = null;
    const closePartial = () => {
      const open = partial;
      partial = null;
      void open?.close().catch(() => undefined);
    };
    const fail = (reason: unknown) => {
      if (cancelled) return;
      cancelled = true;
      clearTimeout(timer);
      closePartial();
      const known = reason instanceof StartupError ? reason : new StartupError("Bridge couldn't connect to this view.");
      if (known.load) setLoadFailures(count => count + 1);
      setFailure({ text: known.message, load: known.load });
    };
    const timer = setTimeout(() => fail(new StartupError("It took too long to start.")), STARTUP_TIMEOUT_MS);
    void (async () => {
      // Both load on the first visual, not with the app: the view alone is
      // over half a megabyte.
      const [{ AppBridge, PostMessageTransport }, viewHtml] = await Promise.all([
        frameRuntime.bridge(),
        personal ? Promise.resolve(personalHtml) : frameRuntime.visual(),
      ]).catch(() => { throw new StartupError("Bridge couldn't load what this view needs.", true); });
      const target = node.contentWindow;
      if (cancelled) return;
      if (!target) throw new StartupError("Bridge couldn't connect to this view.");
      const app = new AppBridge(
        null,
        { name: "bridge", version: "1" },
        personal ? { serverTools: {} } : { openLinks: {}, message: { text: {} } },
        { hostContext: hostContext(latest.current.theme, latest.current.displayMode, node) },
      );
      partial = app as unknown as Bridge;
      app.oninitialized = () => {
        void app.sendToolInput({ arguments: latest.current.input });
      };
      app.onsizechange = ({ height: next }) => {
        if (typeof next !== "number" || !Number.isFinite(next)) return;
        const clamped = Math.max(48, Math.min(personal ? 1200 : Infinity, Math.ceil(next)));
        setHeight(clamped);
        latest.current.onHeight?.(clamped);
      };
      app.onmessage = async ({ content }) => {
        if (personal) throw new Error("Use the native Revise button");
        const text = (Array.isArray(content) ? content : [])
          .map(part => (part && typeof part === "object" && "text" in part && typeof part.text === "string" ? part.text : ""))
          .join("\n")
          .trim();
        if (text) latest.current.actions?.ask?.(text);
        return {};
      };
      app.onopenlink = async ({ url }) => {
        if (personal) throw new Error("Personal previews cannot open external links");
        if (/^https?:\/\//i.test(url)) latest.current.actions?.open?.(url);
        return {};
      };
      app.onrequestdisplaymode = async () => ({ mode: latest.current.displayMode });
      if (personal) app.oncalltool = async ({ name, arguments: args }) => {
        if (!latest.current.onToolCall) throw new Error("Live tools are unavailable in this preview");
        return latest.current.onToolCall(name, args ?? {});
      };
      await app.connect(new PostMessageTransport(target, target));
      if (cancelled) {
        closePartial();
        return;
      }
      clearTimeout(timer);
      partial = null;
      setLoadFailures(0);
      bridge.current = app as unknown as Bridge;
      // Only now that the bridge listens does the view get its document.
      const initial = { theme: latest.current.theme, variables: styleVariables(node) };
      node.srcdoc = personal ? personalViewDocument(viewHtml, initial) : viewDocument(viewHtml, initial);
    })().catch(fail);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      closePartial();
      void bridge.current?.close();
      bridge.current = null;
    };
  }, [personal, personalHtml, personalUri, latest, attempt]);

  useEffect(() => {
    bridge.current?.setHostContext(hostContext(theme, displayMode, frame.current));
  }, [theme, displayMode]);

  if (failure !== null) {
    const reload = failure.load && loadFailures > 1;
    return (
      <div className="p-3" data-mcp-app-failed={personalView?.resourceUri ?? "ui://bridge/visual"}>
        <Alert variant="error">
          <AlertTitle>{title} didn't start.</AlertTitle>
          <AlertDescription>{reload ? `${failure.text} Reloading Bridge usually fixes this.` : failure.text}</AlertDescription>
          <AlertAction>
            <Button size="sm" variant="outline" onClick={() => { setFailure(null); setAttempt(count => count + 1); }}>
              <RotateCcw aria-hidden="true" />Try again
            </Button>
            {reload && <Button size="sm" variant="ghost" onClick={() => frameRuntime.reload()}>Reload Bridge</Button>}
          </AlertAction>
        </Alert>
      </div>
    );
  }

  return (
    <iframe
      key={attempt}
      ref={frame}
      title={title}
      sandbox="allow-scripts"
      referrerPolicy="no-referrer"
      className={cn("block w-full border-0 bg-transparent", theme === "dark" ? "[color-scheme:dark]" : "[color-scheme:light]", className)}
      style={displayMode === "inline" ? { height } : undefined}
      data-mcp-app={personalView?.resourceUri ?? "ui://bridge/visual"}
    />
  );
}

/**
 * Mount the frame only while the card is near the viewport. A long chat with
 * many visuals keeps a handful of live frames, and an unmounted card holds
 * the height its view last reported so nothing jumps. Personal app cards use
 * `useRetainedFrame`, because their views hold state a redraw cannot restore.
 */
export function useNearViewport<T extends Element>(margin = "800px"): [React.RefObject<T>, boolean] {
  const ref = useRef<T>(null);
  const [near, setNear] = useState(typeof IntersectionObserver === "undefined");
  useEffect(() => {
    const node = ref.current;
    if (!node || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(entries => {
      for (const entry of entries) setNear(entry.isIntersecting);
    }, { rootMargin: `${margin} 0px` });
    observer.observe(node);
    return () => observer.disconnect();
  }, [margin]);
  return [ref, near];
}

/**
 * For a personal app card: mount the view near the viewport, and keep it
 * mounted after it scrolls away while it is one of the few most recently
 * seen (see `retention.ts`). Wrap each call the view waits on in `hold`, so
 * the view is never released while a call or an approval is pending. A
 * visual redraws from its input and keeps the plain `useNearViewport`.
 */
export function useRetainedFrame<T extends Element>(): [React.RefObject<T>, boolean, <R>(call: Promise<R>) => Promise<R>] {
  const [ref, near] = useNearViewport<T>();
  const [live, hold] = useRetainedView(near);
  return [ref, live, hold];
}
