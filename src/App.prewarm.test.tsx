// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";
import { bridgeApi } from "./api";

// Characterization of how a new-chat draft is submitted before any prewarm
// exists (testing/perf-prewarm-claude-launch.md, C5). The create call and the
// speed call are pinned so a later change to the draft lifecycle cannot alter
// what a Send with no warm process asks for.

let container: HTMLDivElement | undefined;
let root: Root | undefined;

async function mount(lastWorkspaceId: string | null) {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const store = new Map<string, string>();
  if (lastWorkspaceId) store.set("bridge.chat.lastWorkspaceId", lastWorkspaceId);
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
  container = document.createElement("div");
  document.body.append(container);
  await act(async () => {
    root = createRoot(container!);
    root.render(<App />);
  });
  await settle(20);
  const recommended = [...container.querySelectorAll("button")]
    .find(button => button.textContent === "Use recommended defaults");
  if (recommended) {
    await act(async () => recommended.click());
    await settle(40);
  }
}

afterEach(() => {
  vi.restoreAllMocks();
  act(() => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
});

async function settle(ms: number) {
  await act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); });
}

const byLabel = (label: string) => [...container!.querySelectorAll<HTMLButtonElement>("button")]
  .find(button => button.getAttribute("aria-label") === label);
const composerField = () => [...container!.querySelectorAll<HTMLTextAreaElement>("textarea")]
  .find(field => field.placeholder.startsWith("Ask Bridge"));

async function type(field: HTMLTextAreaElement, text: string) {
  const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
  await act(async () => {
    setValue.call(field, text);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function submitDraft(text: string) {
  await act(async () => byLabel("New Chat")!.click());
  await settle(20);
  const composer = composerField();
  expect(composer, "draft composer present").toBeTruthy();
  await type(composer!, text);
  await act(async () => {
    composer!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  });
  await settle(80);
}

describe("new-chat draft submit before prewarm", () => {
  it.each([
    ["a direct draft", null, null],
    ["a workspace draft", "demo-1", "demo-1"],
  ])("submits %s exactly as today", async (_name, lastWorkspaceId, workspaceId) => {
    await mount(lastWorkspaceId);
    const configured = vi.spyOn(bridgeApi, "createConfiguredChatSession");
    const speed = vi.spyOn(bridgeApi, "updateChatModel");
    await submitDraft("start the work");

    expect(configured).toHaveBeenCalledTimes(1);
    const [params] = configured.mock.calls[0];
    // Today's keys, in today's order: no reservation, no tool choice, no
    // Auto mode for a plain draft.
    expect(Object.keys(params)).toEqual(["workspaceId", "overrides", "expectedRevision", "title"]);
    expect(params).not.toHaveProperty("reservedId");
    expect(params.workspaceId ?? null).toBe(workspaceId);
    expect(params.title).toBeNull();
    expect(params.expectedRevision).toEqual(expect.objectContaining({ application: expect.any(Number), project: expect.any(Number) }));
    // No draft speed was picked, so no speed call follows the create.
    expect(speed).not.toHaveBeenCalled();
  });
});
