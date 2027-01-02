// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { App } from "./App";
import { bridgeApi } from "./api";
import type { LaunchRequest } from "./launch";
import type { BridgeState, Session } from "./types";

let container: HTMLDivElement;
let root: Root;
let launch: (request: LaunchRequest) => void;
let state: BridgeState;
const chat = (id: string, more: Partial<Session> = {}): Session => ({
  id, harness: "claude", kind: "direct", label: id, title: id, status: "idle",
  metricSource: "provider", restorationMode: "native_fork", continuationFidelity: "native", ...more,
}) as Session;
const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
const from: LaunchRequest = { kind: "continue", harness: "claude", nativeSessionId: "old-session" };

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const store = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => store.set(key, value),
    removeItem: (key: string) => store.delete(key), clear: () => store.clear(),
  });
  state = { projects: [], workspaces: [], sessions: [chat("Alpha")], events: [] };
  vi.spyOn(bridgeApi, "state").mockImplementation(async () => ({ ...state, sessions: [...state.sessions] }));
  vi.spyOn(bridgeApi, "onLaunch").mockImplementation(async handler => { launch = handler; return () => {}; });
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  await act(async () => root.render(<App />));
  await settle();
  const recommended = [...container.querySelectorAll("button")].find(button => button.textContent === "Use recommended defaults");
  if (recommended) { await act(async () => recommended.click()); await settle(); }
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("shows a chat arriving, then opens the copy with a note about the original", async () => {
  let arrive!: () => void;
  const call = vi.spyOn(bridgeApi, "continueNativeSession").mockImplementation(() => new Promise(resolve => {
    arrive = () => {
      state.sessions = [chat("Copied chat", { providerSessionId: "old-session" }), ...state.sessions];
      resolve({ sessionId: "Copied chat", mode: "fork" });
    };
  }));
  await act(async () => launch(from));
  expect(call).toHaveBeenCalledWith("claude", "old-session");
  expect(container.textContent).toContain("Your Claude Code chat is on its way");
  await act(async () => arrive());
  await settle();
  expect(container.textContent).not.toContain("Your Claude Code chat is on its way");
  expect(container.querySelector('[data-handoff="waiting"]')?.textContent).toContain("This is a copy of your Claude Code chat.");
});

it("opens a chat Bridge already runs without calling it a copy", async () => {
  vi.spyOn(bridgeApi, "continueNativeSession").mockResolvedValue({ sessionId: "Alpha", mode: "native" });
  await act(async () => launch(from));
  await settle();
  expect(container.querySelector("[data-handoff]")).toBeNull();
});

it("says why a chat did not come over and tries again", async () => {
  const call = vi.spyOn(bridgeApi, "continueNativeSession").mockRejectedValue(new Error("Bridge couldn't find this Claude Code chat."));
  await act(async () => launch(from));
  await settle();
  expect(container.textContent).toContain("This chat didn't come over");
  expect(container.textContent).toContain("couldn't find this Claude Code chat");
  await act(async () => [...container.querySelectorAll("button")].find(button => button.textContent === "Try again")!.click());
  expect(call).toHaveBeenCalledTimes(2);
});
