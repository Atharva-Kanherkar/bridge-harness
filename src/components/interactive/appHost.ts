// The MCP Apps host an app block's view talks to (A9). The view runs in the
// same relay frame as an HTML block and speaks MCP Apps JSON-RPC to its
// parent; the relay passes every message to the host's `MessagePort`, so the
// host splits them: JSON-RPC goes to an ext-apps `AppBridge` over this port
// transport, `{ bridge: 1 }` requests go to `rpc.ts`. An HTML block has no
// host here at all, so nothing it sends can ever call a tool.

import type { CallToolResult, JSONRPCMessage, Transport } from "@modelcontextprotocol/client";
import type { McpUiHostContext } from "@modelcontextprotocol/ext-apps/app-bridge";
import { THEME_PRELUDE } from "../../mcp-apps/viewDocument";
import { LIMITS } from "./rpc";
import { widgetDocument, type FrameTheme } from "./widget";

/** What an app block's host does with its view. */
export interface AppHooks {
  /** The view's HTML, as published or locked. */
  view: string;
  /** The tool input the view gets once it initializes. */
  input: Record<string, unknown>;
  /** One `tools/call` from the view; rejects with the error the view sees. */
  callTool: (tool: string, args: Record<string, unknown>) => Promise<CallToolResult>;
}

/** Whether a message from the frame is MCP Apps JSON-RPC, not one of the block's own requests. */
export function isJsonRpc(message: unknown): message is JSONRPCMessage {
  return !!message && typeof message === "object" && (message as { jsonrpc?: unknown }).jsonrpc === "2.0";
}

/** A `Transport` over the block's port: the host sends through `post`, and the frame's messages come in through `deliver`. */
export class PortTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;
  private closed = false;

  constructor(private readonly post: (message: JSONRPCMessage) => void) {}

  start(): Promise<void> {
    return Promise.resolve();
  }

  send(message: JSONRPCMessage): Promise<void> {
    if (!this.closed) this.post(message);
    return Promise.resolve();
  }

  deliver(message: JSONRPCMessage): void {
    if (!this.closed) this.onmessage?.(message);
  }

  close(): Promise<void> {
    if (!this.closed) {
      this.closed = true;
      this.onclose?.();
    }
    return Promise.resolve();
  }
}

/** An app view's document: the block frame's policy, theme and `window.bridge`, plus the theme prelude MCP Apps views rely on. */
export function appDocument(view: string, theme: FrameTheme): string {
  return widgetDocument(`${THEME_PRELUDE}${view.replace(/^\s*<!doctype\s+html\s*>/i, "")}`, theme);
}

function hostContext(theme: FrameTheme): McpUiHostContext {
  return {
    theme: theme.theme,
    displayMode: "inline",
    availableDisplayModes: ["inline"],
    platform: "web",
    locale: typeof navigator === "undefined" ? "en-US" : navigator.language,
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    styles: { variables: theme.variables as NonNullable<McpUiHostContext["styles"]>["variables"] },
  };
}

export interface AppHost {
  deliver(message: JSONRPCMessage): void;
  setTheme(theme: FrameTheme): void;
  close(): void;
}

/** Loaded on the first app block, never with the page. Kept apart so tests can replace it. */
export const appRuntime = {
  bridge: () => import("@modelcontextprotocol/ext-apps/app-bridge"),
};

/**
 * Connect a host for one view. Resolves once the host listens, so the frame
 * gets the view's document only after nothing it says can be missed.
 */
export async function startAppHost(options: {
  post: (message: JSONRPCMessage) => void;
  theme: FrameTheme;
  hooks: () => AppHooks;
  resize: (height: number) => void;
}): Promise<AppHost> {
  const { AppBridge } = await appRuntime.bridge();
  const transport = new PortTransport(options.post);
  const bridge = new AppBridge(null, { name: "bridge", version: "1" }, { serverTools: {} }, { hostContext: hostContext(options.theme) });
  bridge.oninitialized = () => {
    void bridge.sendToolInput({ arguments: options.hooks().input }).catch(() => undefined);
  };
  bridge.onsizechange = ({ height }) => {
    if (typeof height === "number" && Number.isFinite(height)) options.resize(Math.min(LIMITS.maxHeight, Math.max(LIMITS.minHeight, Math.ceil(height))));
  };
  bridge.onmessage = async () => {
    throw new Error("App blocks cannot send messages to a chat");
  };
  bridge.onopenlink = async () => {
    throw new Error("App blocks cannot open links");
  };
  bridge.onrequestdisplaymode = async () => ({ mode: "inline" as const });
  bridge.oncalltool = async ({ name, arguments: args }) => options.hooks().callTool(name, args ?? {});
  await bridge.connect(transport);
  return {
    deliver: message => transport.deliver(message),
    setTheme: theme => bridge.setHostContext(hostContext(theme)),
    close: () => void bridge.close().catch(() => undefined),
  };
}

/**
 * Keys sorted at every level, as `notes/publish.rs` writes canonical JSON.
 * Like `JSON.stringify`, an object property that is `undefined` is left out
 * (the author's Bridge never saw it: the call crossed to Rust as JSON) and
 * one in an array is `null`.
 */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const entries = Object.keys(record)
      .filter(key => record[key] !== undefined)
      .sort()
      .map(key => `${JSON.stringify(key)}:${canonicalJson(record[key])}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

/** The error a view sees when a tool needs Bridge and there is no kept read for it. */
export const CONNECTORS_BRIDGE_ONLY = "connectors_bridge_only";

export interface KeptCall {
  tool: string;
  arguments: unknown;
  result: unknown;
}

/**
 * Answers a view's call from the author's kept reads: the result kept for
 * the same tool and arguments, or the `connectors_bridge_only` error. Used
 * on the web and in Bridge before the reader approves a connection.
 */
export function snapshotCaller(calls: readonly KeptCall[]): AppHooks["callTool"] {
  const kept = new Map(calls.map(call => [`${call.tool}\n${canonicalJson(call.arguments)}`, call.result]));
  return (tool, args) => {
    const result = kept.get(`${tool}\n${canonicalJson(args)}`);
    if (result && typeof result === "object" && Array.isArray((result as { content?: unknown }).content)) return Promise.resolve(result as CallToolResult);
    return Promise.reject(new Error(CONNECTORS_BRIDGE_ONLY)); // raw-error: the view's own call error, a fixed code it can read
  };
}
