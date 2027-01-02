// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { AgentConversation } from "./AgentConversation";
import { asWireKind } from "../transcript/wire";
import type { AgentEvent, Session } from "../types";

// Its own file: framer-motion reads the preference once per module and keeps it.

const session = { id: "s", workspaceId: "w", harness: "codex", label: "Chat", status: "working", startedAt: "now", kind: "chat" } as Session;
const reading = {
  id: 1, sessionId: "s", sequence: 1, protocolVersion: 1, kind: asWireKind("tool.started"), itemId: "r", role: null, status: "inProgress",
  title: "Read", text: null, data: { name: "Read", input: { file_path: "src/app.ts" } }, providerMeta: {}, createdAt: "now",
} as AgentEvent;

it("names live work without moving anything when the reader asked for less motion", async () => {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query.includes("reduce"), media: query, onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false,
  }));
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  for (const [events, says] of [[[], "Thinking"], [[reading], "Reading app.ts"]] as const) {
    await act(async () => root.render(<AgentConversation session={session} working events={[...events]} onResolve={() => undefined} />));
    const row = host.querySelector("[data-live-row]");
    expect(row?.textContent).toContain(says);
    expect(row?.querySelector("svg[data-harness]")).not.toBeNull();
    expect(host.querySelector(".harness-mark-live")).toBeNull();
  }
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});
