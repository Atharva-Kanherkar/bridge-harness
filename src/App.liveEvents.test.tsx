// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { App } from "./App";
import { bridgeApi } from "./api";
import type { AgentEvent, BridgeState, Session } from "./types";

// Both are drawn straight from the root component, so they count its renders.
const renders = vi.hoisted(() => ({ sidebar: 0, toolbar: 0 }));
vi.mock("./components/BridgeSidebar", async importOriginal => {
  const original = await importOriginal<typeof import("./components/BridgeSidebar")>();
  return { ...original, BridgeSidebar: (props: Parameters<typeof original.BridgeSidebar>[0]) => { renders.sidebar += 1; return <original.BridgeSidebar {...props} />; } };
});
vi.mock("./components/SessionToolbar", async importOriginal => {
  const original = await importOriginal<typeof import("./components/SessionToolbar")>();
  return { ...original, SessionToolbar: (props: Parameters<typeof original.SessionToolbar>[0]) => { renders.toolbar += 1; return <original.SessionToolbar {...props} />; } };
});

let container: HTMLDivElement;
let root: Root;
let push: (event: AgentEvent) => void;
const chat = (id: string, activeTurnId?: string): Session => ({
  id, harness: "claude", kind: "chat", label: id, title: id, status: "working", activeTurnId,
  metricSource: "provider", restorationMode: "fresh", continuationFidelity: "native",
} as Session);
const frame = (sessionId: string, kind: string, extra: Partial<AgentEvent> = {}) =>
  ({ id: 0, sequence: 0, sessionId, kind, text: null, itemId: null, data: {}, providerMeta: {}, createdAt: new Date().toISOString(), ...extra }) as unknown as AgentEvent;
const settle = (ms = 60) => act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); });

beforeEach(async () => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const store = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => store.set(key, value),
    removeItem: (key: string) => store.delete(key), clear: () => store.clear(),
  } });
  const state: BridgeState = { projects: [], workspaces: [], sessions: [chat("Alpha", "turn-a"), chat("Beta", "turn-b")], events: [] };
  vi.spyOn(bridgeApi, "state").mockImplementation(async () => state);
  vi.spyOn(bridgeApi, "onAgentEvent").mockImplementation(async handler => { push = handler; return () => undefined; });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root.render(<App />));
  await settle();
  const recommended = [...container.querySelectorAll("button")].find(button => button.textContent === "Use recommended defaults");
  if (recommended) { await act(async () => recommended.click()); await settle(); }
  const row = [...container.querySelectorAll<HTMLButtonElement>("button[data-tip]")].find(button => button.dataset.tip?.startsWith("Alpha —"));
  await act(async () => row!.click());
  await settle(400);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

it("draws streamed text without rendering the root or the sidebar", async () => {
  await act(async () => push(frame("Alpha", "message.delta", { itemId: "reply", text: "First words" })));
  await settle();
  expect(container.textContent).toContain("First words");
  const before = { ...renders };
  for (const word of [" then", " more", " text"]) {
    await act(async () => push(frame("Alpha", "message.delta", { itemId: "reply", text: word })));
    await act(async () => push(frame("Beta", "message.delta", { itemId: "other", text: word })));
    await settle(40);
  }
  // The reveal paces text over frames, and React draws once per act.
  for (let step = 0; step < 60 && !container.textContent!.includes("First words then more text"); step += 1) await settle(20);
  expect(container.textContent).toContain("First words then more text");
  expect(renders).toEqual(before);
});

it("still shows another chat's new step in the sidebar", async () => {
  await act(async () => push(frame("Beta", "turn.started", { data: { turnId: "turn-b" } })));
  await act(async () => push(frame("Beta", "tool.started", { itemId: "run", status: "inProgress", data: { type: "commandExecution", command: "cargo test" } })));
  await settle();
  const sidebar = container.querySelector("aside, nav")?.parentElement?.textContent ?? "";
  expect(sidebar).toContain("cargo test");
});
