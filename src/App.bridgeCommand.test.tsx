// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { App } from "./App";
import { bridgeApi } from "./api";

let container: HTMLDivElement;
let root: Root;
const settle = (ms = 40) => act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); });
const question = () => document.querySelector('[data-testid="bridge-command-dialog"]');
const warmStart = () => document.querySelector('[data-testid="warm-start-dialog"]');
const appears = (find: () => Element | null) => vi.waitFor(async () => { await settle(); expect(find()).toBeTruthy(); }, 6_000);
const press = (label: string) => act(async () => [...document.querySelectorAll("button")].find(button => button.textContent === label)!.click());

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const store = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => store.set(key, value),
    removeItem: (key: string) => store.delete(key), clear: () => store.clear(),
  });
  vi.spyOn(bridgeApi, "bridgeCommandStatus").mockResolvedValue({ on: false, ask: true, unavailable: null, agents: [{ id: "claude", state: "missing" }] });
  vi.spyOn(bridgeApi, "getAppPreferences").mockResolvedValue({ revision: 0, values: { warmStart: {} } });
});

async function open() {
  // The usage panel is always there and hidden by this class; jsdom has no stylesheet of its own.
  document.head.append(Object.assign(document.createElement("style"), { textContent: ".invisible { visibility: hidden }" }));
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  await act(async () => root.render(<App />));
  const recommended = () => [...container.querySelectorAll("button")].find(button => button.textContent === "Use recommended defaults");
  const newChat = () => container.querySelector<HTMLButtonElement>('button[aria-label="New Chat"]');
  await appears(() => recommended() ?? newChat());
  await act(async () => recommended()?.click());
  await appears(newChat);
  await act(async () => newChat()!.click());
}

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  document.head.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

vi.setConfig({ testTimeout: 20_000 });

it("asks on the new-chat screen, and not again after a no", async () => {
  await open();
  await appears(question);
  await press("Not now");
  await settle();
  expect(question()).toBeNull();
});

it("asks when the chat's defaults could not be loaded", async () => {
  vi.spyOn(bridgeApi, "resolveChatSettings").mockRejectedValue(new Error("Selected model does not support this thinking effort."));
  await open();
  await appears(question);
});

it("waits for the defaults, and lets the warm-start question go first", async () => {
  const resolve = bridgeApi.resolveChatSettings;
  let answer!: () => void;
  const held = new Promise<void>(done => { answer = done; });
  vi.spyOn(bridgeApi, "resolveChatSettings").mockImplementation(async params => {
    await held;
    const resolved = await resolve(params);
    return { ...resolved, model: { ...resolved.model, harness: "antigravity-acp", model: null } };
  });
  await open();
  await settle();
  expect(question(), "the defaults are not known yet").toBeNull();
  await act(async () => answer());
  await appears(warmStart);
  expect(question()).toBeNull();
  await press("Don't start early");
  await settle();
  expect(warmStart()).toBeNull();
});
