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
import { styleVariables } from "./styleVariables";
export { VIEW_CSP, viewDocument } from "./viewDocument";

export type DisplayMode = "inline" | "fullscreen";

export type { FrameActions } from "./frameActions";

export { styleVariables };

function hostContext(theme: "light" | "dark", displayMode: DisplayMode, anchor?: Element | null): McpUiHostContext {
  return {
    theme,
    displayMode,
    availableDisplayModes: ["inline", "fullscreen"],
    platform: "desktop",
    locale: typeof navigator === "undefined" ? "en-US" : navigator.language,
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    styles: { variables: styleVariables(anchor) as NonNullable<McpUiHostContext["styles"]>["variables"] },
  };
}

interface Props {
  input: Record<string, unknown>;
  theme: "light" | "dark";
  displayMode?: DisplayMode;
  className?: string;
  initialHeight?: number;
  onHeight?: (height: number) => void;
  title: string;
  personalView: { html: string; resourceUri: string };
  onToolCall?: (tool: string, args: Record<string, unknown>) => Promise<CallToolResult>;
  onState?: (state: FrameState) => void;
  retryLabel?: string;
  requireHandshake?: boolean;
}

export type FrameState = "loading" | "waiting" | "ready" | "failed";

type Bridge = {
  setHostContext(context: Record<string, unknown>): void;
  sendToolInput(params: { arguments: Record<string, unknown> }): Promise<void>;
  close(): Promise<void>;
};

export const frameRuntime = {
  bridge: () => import("@modelcontextprotocol/ext-apps/app-bridge"),
  reload: () => window.location.reload(),
};

export const STARTUP_TIMEOUT_MS = 15_000;
export const VIEW_HANDSHAKE_TIMEOUT_MS = 10_000;

class StartupError extends Error {
  constructor(message: string, readonly load = false) { super(message); }
}

type Failure = { text: string; load: boolean };

export function McpAppFrame({ input, theme, displayMode = "inline", className, initialHeight = 320, onHeight, title, personalView, onToolCall, onState, retryLabel = "Try again", requireHandshake = false }: Props) {
  const frame = useRef<HTMLIFrameElement>(null);
  const bridge = useRef<Bridge | null>(null);
  const [height, setHeight] = useState(initialHeight);
  const [attempt, setAttempt] = useState(0);
  const [failure, setFailure] = useState<Failure | null>(null);
  const [loadFailures, setLoadFailures] = useState(0);
  const latest = useLatest({ input, theme, displayMode, onHeight, onToolCall, onState, requireHandshake });
  const personalHtml = personalView.html;
  const personalUri = personalView.resourceUri;

  useLayoutEffect(() => {
    const node = frame.current;
    if (!node) return;
    let cancelled = false;
    let partial: Bridge | null = null;
    const closePartial = () => {
      const open = partial;
      partial = null;
      void open?.close().catch(() => undefined);
    };
    let handshake: ReturnType<typeof setTimeout> | undefined;
    const report = (state: FrameState) => latest.current.onState?.(state);
    const fail = (reason: unknown) => {
      if (cancelled) return;
      cancelled = true;
      clearTimeout(timer);
      clearTimeout(handshake);
      closePartial();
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
      const initial = { theme: latest.current.theme, variables: styleVariables(node) };
      node.srcdoc = personalViewDocument(personalHtml, initial);
      report("waiting");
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

export function useRetainedFrame<T extends Element>(): [React.RefObject<T>, boolean, <R>(call: Promise<R>) => Promise<R>] {
  const [ref, near] = useNearViewport<T>();
  const [live, hold] = useRetainedView(near);
  return [ref, live, hold];
}
