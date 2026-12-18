import type { CallToolResult, JSONRPCMessage, Transport } from "@modelcontextprotocol/client";
import type { McpUiHostContext } from "@modelcontextprotocol/ext-apps/app-bridge";
import { THEME_PRELUDE } from "../../mcp-apps/viewDocument";
import { LIMITS } from "./rpc";
import { widgetDocument, type FrameTheme } from "./widget";

export interface AppHooks {
  view: string;
  input: Record<string, unknown>;
  callTool: (tool: string, args: Record<string, unknown>) => Promise<CallToolResult>;
}

export function isJsonRpc(message: unknown): message is JSONRPCMessage {
  return !!message && typeof message === "object" && (message as { jsonrpc?: unknown }).jsonrpc === "2.0";
}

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

export const appRuntime = {
  bridge: () => import("@modelcontextprotocol/ext-apps/app-bridge"),
};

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

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.keys(value as Record<string, unknown>)
      .sort()
      .map(key => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

export const CONNECTORS_BRIDGE_ONLY = "connectors_bridge_only";

export interface KeptCall {
  tool: string;
  arguments: unknown;
  result: unknown;
}

export function snapshotCaller(calls: readonly KeptCall[]): AppHooks["callTool"] {
  const kept = new Map(calls.map(call => [`${call.tool}\n${canonicalJson(call.arguments)}`, call.result]));
  return (tool, args) => {
    const result = kept.get(`${tool}\n${canonicalJson(args)}`);
    if (result && typeof result === "object" && Array.isArray((result as { content?: unknown }).content)) return Promise.resolve(result as CallToolResult);
    return Promise.reject(new Error(CONNECTORS_BRIDGE_ONLY)); // raw-error: the view's own call error, a fixed code it can read
  };
}
