// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("./updater", async importOriginal => ({
  ...(await importOriginal<typeof import("./updater")>()),
  checkForUpdate: async () => ({ version: "0.42.0", currentVersion: "0.41.2", body: null, channel: "stable" }),
}));

import { App } from "./App";
import { bridgeApi } from "./api";
import type { ReviewJob } from "./protocol/generated/protocol";

let container: HTMLDivElement;
let root: Root;
const reviewHandlers: Array<(payload: { job: ReviewJob }) => void> = [];

const settle = async () => {
  for (let i = 0; i < 3; i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
};

beforeEach(async () => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  await bridgeApi.resetModelProfiles();
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  const store = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => { store.set(key, String(value)); },
      removeItem: (key: string) => { store.delete(key); },
      clear: () => store.clear(),
      key: () => null,
      length: 0,
    },
  });
  reviewHandlers.length = 0;
  vi.spyOn(bridgeApi, "onReviewJobUpdated").mockImplementation(async handler => { reviewHandlers.push(handler); return () => {}; });
  container = document.createElement("div");
  document.body.append(container);
  await act(async () => { root = createRoot(container); root.render(<App />); });
  await settle();
  const recommended = [...container.querySelectorAll("button")].find(button => button.textContent === "Use recommended defaults");
  if (recommended) { await act(async () => recommended.click()); await settle(); }
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

const notices = () => [...document.querySelectorAll<HTMLElement>('[data-slot="notice"]')];
const notice = () => notices().find(card => card.textContent?.includes("Bridge 0.42.0 is available"));
const waiting = () => container.querySelector<HTMLButtonElement>('button[aria-label="Update to Bridge 0.42.0"]');

it("keeps a dismissed update in the sidebar, and brings its notice back from there", async () => {
  expect(notice()).toBeDefined();
  expect(waiting()).toBeNull();
  await act(async () => notice()!.querySelector<HTMLButtonElement>('button[aria-label="Dismiss notification"]')!.click());
  await vi.waitFor(async () => { await settle(); expect(waiting()).not.toBeNull(); expect(notice()).toBeUndefined(); });
  await act(async () => waiting()!.click());
  await settle();
  expect(notice()).toBeDefined();
  expect(waiting()).toBeNull();
});

it("shows the notice it brings back even when other notices fill the tray", async () => {
  await act(async () => notice()!.querySelector<HTMLButtonElement>('button[aria-label="Dismiss notification"]')!.click());
  await vi.waitFor(async () => { await settle(); expect(waiting()).not.toBeNull(); });
  for (const number of [7, 8, 9]) {
    for (const status of ["reviewing", "failed"] as const) {
      const job: ReviewJob = {
        id: `j${number}`, workspaceId: "w", number, headSha: "abc", status, trigger: "manual", postMode: "draft", harnesses: ["claude"],
        findingCounts: { total: 0, critical: 0, major: 0, minor: 0, nit: 0 }, createdAt: "2026-11-24T10:00:00.000Z",
      };
      await act(async () => { reviewHandlers.forEach(handler => handler({ job })); });
    }
  }
  expect(notices().some(card => card.hidden)).toBe(true);
  await act(async () => waiting()!.click());
  await settle();
  expect(notice()).toBeDefined();
  expect(notice()!.hidden).toBe(false);
});
