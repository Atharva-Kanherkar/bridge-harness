// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";
import { bridgeApi } from "./api";
import * as pathPicker from "./pathPicker";

// Contract: testing/feat-composer-attach-files.md.

vi.setConfig({ testTimeout: 30_000 });

let container: HTMLDivElement;
let root: Root;

const settle = (ms = 40) => act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); });

beforeEach(async () => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const store = new Map([["bridge.agent-onboarding.v1", "complete"]]);
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, String(value)); },
    removeItem: (key: string) => { store.delete(key); },
    clear: () => store.clear(),
    key: () => null,
    length: 0,
  });
  HTMLElement.prototype.scrollIntoView = vi.fn();
  container = document.createElement("div");
  document.body.append(container);
  await act(async () => {
    root = createRoot(container);
    root.render(<App />);
  });
  await settle();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const PNG = { mediaType: "image/png", base64Data: "iVBORw0KGgo=" };
const thumbnails = () => [...container.querySelectorAll<HTMLImageElement>('img[alt^="Attached image"]')].map(image => image.src);

const field = (...starts: string[]) => [...container.querySelectorAll<HTMLTextAreaElement>("textarea")]
  .find(item => starts.some(start => item.placeholder.startsWith(start)));
const draftField = () => field("Ask Bridge");
const chatField = () => field("Message Bridge", "Send a follow-up");

async function type(target: HTMLTextAreaElement, text: string) {
  const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
  await act(async () => {
    setValue.call(target, text);
    target.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function attachFiles() {
  await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="Attach files"]')!.click());
  await settle();
}

describe("attaching files from the composer", () => {
  it("adds the picked file to the new-chat draft", async () => {
    vi.spyOn(pathPicker, "pickFiles").mockResolvedValue(["/tmp/data.json"]);
    await type(draftField()!, "explain");
    await attachFiles();
    expect(draftField()!.value).toBe("explain @/tmp/data.json ");
  });

  it("takes images and files from one pick, each as what it is", async () => {
    vi.spyOn(pathPicker, "pickFiles").mockResolvedValue(["/tmp/shot.png", "/tmp/data.json"]);
    vi.spyOn(bridgeApi, "readImageFile").mockImplementation(async path => path.endsWith(".png") ? { image: PNG } : {});
    await type(draftField()!, "explain");
    await attachFiles();
    expect(draftField()!.value).toBe("explain @/tmp/data.json ");
    expect(thumbnails()).toEqual([`data:image/png;base64,${PNG.base64Data}`]);
  });

  it("adds the picked files to an open chat's draft, and keeps the draft on cancel", async () => {
    await type(draftField()!, "hello");
    await act(async () => { draftField()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
    await settle(150);
    vi.spyOn(pathPicker, "pickFiles").mockResolvedValueOnce([]).mockResolvedValueOnce(["/tmp/a.csv", "/tmp/my notes.md"]);
    await type(chatField()!, "compare");
    await attachFiles();
    expect(chatField()!.value).toBe("compare");
    await attachFiles();
    expect(chatField()!.value).toBe('compare @/tmp/a.csv @"/tmp/my notes.md" ');
  });
});
