/**
 * The host half of MCP Apps for Bridge's personal-app previews.
 *
 * The view runs in `<iframe sandbox="allow-scripts">` with no
 * `allow-same-origin`, so it has an opaque origin, and under a CSP injected
 * ahead of its own markup. The content sits inside a trusted relay frame:
 * its frame-src policy blocks the inner view's self-navigation. Views
 * receive stored, hashed HTML.
 *
 * Messages go through the official ext-apps `AppBridge` over a
 * `PostMessageTransport` that accepts only messages whose source is this
 * frame's window. The bridge connects before the document loads, so the
 * view's `ui/initialize` can never arrive to nobody.
 *
 * A connected transport says nothing about the view. The frame is `ready`
 * only once the view has completed the handshake and taken its input. Where
 * the caller requires that (a draft about to be locked), a view that stays
 * silent fails like any other start; a saved app's view is left on screen.
 */

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { RotateCcw } from "lucide-react";
import type { McpUiHostContext } from "@modelcontextprotocol/ext-apps/app-bridge";
import type { CallToolResult } from "@modelcontextprotocol/client";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { personalViewDocument } from "./viewDocument";
import { useRetainedView } from "./retention";
import { useLatest } from "../useLatest";
export { VIEW_CSP, viewDocument } from "./viewDocument";

export type DisplayMode = "inline" | "fullscreen";

export type { FrameActions } from "./frameActions";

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
  /** The tool input the view receives after it initializes. */
  input: Record<string, unknown>;
  theme: "light" | "dark";
  displayMode?: DisplayMode;
  className?: string;
  /** Height to hold before the view reports its own. */
  initialHeight?: number;
  onHeight?: (height: number) => void;
  title: string;
  /** The stored view, always nested under the trusted navigation guard. */
  personalView: { html: string; resourceUri: string };
  onToolCall?: (tool: string, args: Record<string, unknown>) => Promise<CallToolResult>;
  /** Where the start stands. Called on every change, a retry included. */
  onState?: (state: FrameState) => void;
  /** The retry button's words; a draft says "Retry preview". */
  retryLabel?: string;
  /**
   * Fail the start when the view has not initialized within
   * `VIEW_HANDSHAKE_TIMEOUT_MS`. For a draft, whose view must work before it
   * is locked. A saved app's view keeps showing whatever it drew.
   */
  requireHandshake?: boolean;
}

/**
 * Where a frame's start stands: Bridge's own modules are `loading`, the
 * document is in and Bridge is `waiting` for the view's handshake, the view
 * initialized and took its input (`ready`), or the start `failed`.
 */
export type FrameState = "loading" | "waiting" | "ready" | "failed";

type Bridge = {
  setHostContext(context: Record<string, unknown>): void;
  sendToolInput(params: { arguments: Record<string, unknown> }): Promise<void>;
  close(): Promise<void>;
};

/** What the frame loads on first use, and the page reload that clears a
 *  module the browser failed to load. Kept apart so tests can replace them. */
export const frameRuntime = {
  bridge: () => import("@modelcontextprotocol/ext-apps/app-bridge"),
  reload: () => window.location.reload(),
};

/** How long loading the host's modules and connecting the bridge may take. */
export const STARTUP_TIMEOUT_MS = 15_000;
/** How long the view may take, once it has its document, to initialize. */
export const VIEW_HANDSHAKE_TIMEOUT_MS = 10_000;

/** Why a frame did not start, in the person's terms. */
class StartupError extends Error {
  constructor(message: string, readonly load = false) { super(message); }
}

/** What the card says about a start that failed: a sentence Bridge wrote. */
type Failure = { text: string; load: boolean };

export function McpAppFrame({ input, theme, displayMode = "inline", className, initialHeight = 320, onHeight, title, personalView, onToolCall, onState, retryLabel = "Try again", requireHandshake = false }: Props) {
  const frame = useRef<HTMLIFrameElement>(null);
  const bridge = useRef<Bridge | null>(null);
  const [height, setHeight] = useState(initialHeight);
  // A start that failed shows why, and each Try again is a fresh frame.
  const [attempt, setAttempt] = useState(0);
  const [failure, setFailure] = useState<Failure | null>(null);
  // Chromium keeps a module that failed to load failed until the page
  // reloads, so a second load failure offers that too. WebKit fetches again.
  const [loadFailures, setLoadFailures] = useState(0);
  const latest = useLatest({ input, theme, displayMode, onHeight, onToolCall, onState, requireHandshake });
  // The frame is rebuilt only when the view itself changes, so the effect
  // reads it as plain values rather than as an object made each render.
  const personalHtml = personalView.html;
  const personalUri = personalView.resourceUri;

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
    // The view's handshake has its own bound, started with its document.
    let handshake: ReturnType<typeof setTimeout> | undefined;
    const report = (state: FrameState) => latest.current.onState?.(state);
    const fail = (reason: unknown) => {
      if (cancelled) return;
      cancelled = true;
      clearTimeout(timer);
      clearTimeout(handshake);
      closePartial();
      // A view that connected and then never started is closed too.
      void bridge.current?.close().catch(() => undefined);
      bridge.current = null;
      report("failed");
      const known = reason instanceof StartupError ? reason : new StartupError("Bridge couldn't connect to this view.");
      if (known.load) setLoadFailures(count => count + 1);
      setFailure({ text: known.message, load: known.load });
    };
    const timer = setTimeout(() => fail(new StartupError("It took too long to start.")), STARTUP_TIMEOUT_MS);
    report("loading");
    void (async () => {
      // Loads on the first app view, not with the app.
      const { AppBridge, PostMessageTransport } = await frameRuntime.bridge()
        .catch(() => { throw new StartupError("Bridge couldn't load what this view needs.", true); });
      const target = node.contentWindow;
      if (cancelled) return;
      if (!target) throw new StartupError("Bridge couldn't connect to this view.");
      const app = new AppBridge(
        null,
        { name: "bridge", version: "1" },
        { serverTools: {} },
        { hostContext: hostContext(latest.current.theme, latest.current.displayMode, node) },
      );
      partial = app as unknown as Bridge;
      app.oninitialized = () => {
        // An attempt that failed or was retried no longer speaks.
        if (cancelled) return;
        clearTimeout(handshake);
        app.sendToolInput({ arguments: latest.current.input }).then(
          () => { if (!cancelled) report("ready"); },
          () => fail(new StartupError("Bridge couldn't give this view its input.")),
        );
      };
      app.onsizechange = ({ height: next }) => {
        if (typeof next !== "number" || !Number.isFinite(next)) return;
        const clamped = Math.max(48, Math.min(1200, Math.ceil(next)));
        setHeight(clamped);
        latest.current.onHeight?.(clamped);
      };
      app.onmessage = async () => {
        throw new Error("Use the native Revise button");
      };
      app.onopenlink = async () => {
        throw new Error("Personal previews cannot open external links");
      };
      app.onrequestdisplaymode = async () => ({ mode: latest.current.displayMode });
      app.oncalltool = async ({ name, arguments: args }) => {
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
      node.srcdoc = personalViewDocument(personalHtml, initial);
      report("waiting");
      // The bound is a policy read when it falls due, never a reason to build
      // the frame again: a draft that is locked keeps the view it has.
      handshake = setTimeout(() => {
        if (latest.current.requireHandshake) fail(new StartupError("This view never finished starting. Its code may be missing the MCP Apps handshake."));
      }, VIEW_HANDSHAKE_TIMEOUT_MS);
    })().catch(fail);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      clearTimeout(handshake);
      closePartial();
      void bridge.current?.close();
      bridge.current = null;
    };
  }, [personalHtml, personalUri, latest, attempt]);

  useEffect(() => {
    bridge.current?.setHostContext(hostContext(theme, displayMode, frame.current));
  }, [theme, displayMode]);

  if (failure !== null) {
    const reload = failure.load && loadFailures > 1;
    return (
      <div className="p-3" data-mcp-app-failed={personalView.resourceUri}>
        <Alert variant="error">
          <AlertTitle>{title} didn't start.</AlertTitle>
          <AlertDescription>{reload ? `${failure.text} Reloading Bridge usually fixes this.` : failure.text}</AlertDescription>
          <AlertAction>
            <Button size="sm" variant="outline" onClick={() => { setFailure(null); setAttempt(count => count + 1); }}>
              <RotateCcw aria-hidden="true" />{retryLabel}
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
      data-mcp-app={personalView.resourceUri}
    />
  );
}

/**
 * Mount the frame only while the card is near the viewport. A long chat with
 * many frames keeps a handful live, and an unmounted card holds the height
 * its view last reported so nothing jumps. Personal app cards use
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
 * the view is never released while a call or an approval is pending. An
 * HTML render redraws from its input and keeps the plain `useNearViewport`.
 */
export function useRetainedFrame<T extends Element>(): [React.RefObject<T>, boolean, <R>(call: Promise<R>) => Promise<R>] {
  const [ref, near] = useNearViewport<T>();
  const [live, hold] = useRetainedView(near);
  return [ref, live, hold];
}
