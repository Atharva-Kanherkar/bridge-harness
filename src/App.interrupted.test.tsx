// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";
import { bridgeApi } from "./api";
import { acceptApplicationChatDefaults, resetActiveTurnInputForTests } from "./activeTurnSettings";
import { WARM_OPEN_MS } from "./chatWarmup";
import { CONTINUATION_TEXT, CONTINUE, DRAFT_FOLLOW_UP, INTERRUPTED_EXPLANATION } from "./components/InterruptedMarker";

// xterm paints to canvas, which jsdom lacks; the pane only needs to mount here.
vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    options: Record<string, unknown> = {};
    open() {}
    loadAddon() {}
    dispose() {}
    onData() { return { dispose() {} }; }
    write() {}
    writeln() {}
  },
}));
vi.mock("@xterm/addon-fit", () => ({ FitAddon: class { fit() {} } }));

if (typeof Element !== "undefined" && !Element.prototype.getAnimations) {
  Element.prototype.getAnimations = () => [];
}

class MockResizeObserver {
  callback: ResizeObserverCallback;
  constructor(callback: ResizeObserverCallback) { this.callback = callback; }
  observe() { this.callback([{ contentRect: { width: 1280 } } as ResizeObserverEntry], this as unknown as ResizeObserver); }
  unobserve() {}
  disconnect() {}
}

// The mock's cut-off chat, end to end: the sidebar row says so, the transcript
// explains it, and Draft a follow-up fills the composer without sending or
// losing a draft.

let container: HTMLDivElement;
let root: Root;

async function settle(rounds = 6) {
  for (let i = 0; i < rounds; i++) {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  }
}

const TITLE = "Write the event ledger migration";
const cutOffRow = () => [...container.querySelectorAll<HTMLButtonElement>("button[data-tip]")]
  .find(row => (row.dataset.tip ?? "").startsWith(`${TITLE} — `));
/** The mock's chats with no title, and the row of the first one. */
const UNTITLED = ["session-1", "session-2"];
const untitledRow = () => [...container.querySelectorAll<HTMLButtonElement>("button[data-tip]")].find(row => row.dataset.tip?.startsWith("New chat — "));
const composer = () => [...container.querySelectorAll<HTMLTextAreaElement>("textarea")]
  .find(field => field.placeholder.startsWith("Message Bridge") || field.placeholder.startsWith("Send a follow-up"));
const marker = () => container.querySelector<HTMLElement>("[data-interrupted-marker]");
const continueButton = () => [...(marker()?.querySelectorAll<HTMLButtonElement>("button") ?? [])].find(button => button.textContent === DRAFT_FOLLOW_UP);

const sendNow = () => [...(marker()?.querySelectorAll<HTMLButtonElement>("button") ?? [])].find(button => button.textContent === CONTINUE);

async function click(element: Element) {
  await act(async () => { element.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
  await settle(2);
}

/** The chat on screen stays there, with the window in front, for longer than an agent waits to start. */
async function staysOpen() {
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, WARM_OPEN_MS + 200)); });
}

async function type(text: string) {
  const box = composer()!;
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!;
    setter.call(box, text);
    box.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function openCutOffChat() {
  const row = cutOffRow();
  expect(row, "the mock has a cut-off demo chat in the sidebar").toBeTruthy();
  await click(row!);
  expect(marker(), "the cut-off chat shows its marker").toBeTruthy();
  expect(composer(), "the cut-off chat has a composer").toBeTruthy();
}

beforeAll(async () => {
  vi.stubGlobal("ResizeObserver", MockResizeObserver);
  await bridgeApi.resetModelProfiles();
});

beforeEach(async () => {
  resetActiveTurnInputForTests();
  acceptApplicationChatDefaults({ application: { revision: 0, defaults: {} } });
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const store = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => { store.set(key, value); },
      removeItem: (key: string) => { store.delete(key); },
      clear: () => store.clear(),
      key: () => null,
      length: 0,
    },
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root.render(<App />));
  await settle();
  const recommended = [...container.querySelectorAll("button")].find(button => button.textContent === "Use recommended defaults");
  if (recommended) { await click(recommended); await settle(4); }
});

afterEach(() => {
  vi.restoreAllMocks();
  act(() => root?.unmount());
  container?.remove();
});

describe("a chat Bridge closed mid-turn", () => {
  it("reads as cut off in the sidebar, with the whole account in the row's hover", () => {
    const row = cutOffRow();
    expect(row).toBeTruthy();
    expect(row!.textContent).toContain("cut off");
    expect(row!.dataset.tip).toContain(INTERRUPTED_EXPLANATION);
  });

  it("puts the note in an empty composer, focuses it, and sends nothing", async () => {
    await openCutOffChat();
    const submit = vi.spyOn(bridgeApi, "submitInput");
    const start = vi.spyOn(bridgeApi, "startChatSession");
    await click(continueButton()!);
    expect(composer()!.value).toBe(CONTINUATION_TEXT);
    expect(document.activeElement).toBe(composer());
    await settle(2);
    expect(submit).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
  });

  it("keeps a draft already in the composer and adds the note below it, once", async () => {
    await openCutOffChat();
    await type("Also rename the table to event_ledger.");
    await click(continueButton()!);
    expect(composer()!.value).toBe(`Also rename the table to event_ledger.\n${CONTINUATION_TEXT}`);
    await click(continueButton()!);
    expect(composer()!.value).toBe(`Also rename the table to event_ledger.\n${CONTINUATION_TEXT}`);
  });

  it("offers the chat's own changes beside the warning and opens the Changes pane, sending nothing", async () => {
    await openCutOffChat();
    await settle(6);
    const review = [...marker()!.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent?.startsWith("Review "));
    expect(review?.textContent).toBe("Review chat changes · 2 files");
    const submit = vi.spyOn(bridgeApi, "submitInput");
    await click(review!);
    const header = container.querySelector<HTMLButtonElement>('button[aria-label^="Review this chat\'s changes"]');
    expect(header?.getAttribute("aria-pressed"), "the Changes pane is open").toBe("true");
    expect(submit).not.toHaveBeenCalled();
    expect(composer()!.value, "reviewing leaves the composer alone").toBe("");
  });

  it("keeps its warning while it is only opened: its agent starts at the first keystroke", async () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const warm = vi.spyOn(bridgeApi, "warmChat").mockResolvedValue(true);
    await click(untitledRow()!);
    await staysOpen();
    expect(warm, "any other chat is started when it is opened").toHaveBeenCalledTimes(1);

    await openCutOffChat();
    await staysOpen();
    expect(warm).toHaveBeenCalledTimes(1);
    expect(marker()).toBeTruthy();
    await type("carry on");
    expect(warm).toHaveBeenLastCalledWith("session-interrupted");
  }, 15_000);

  it("is not the only one that waits: opening any chat that has ended does not reopen it", async () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const warm = vi.spyOn(bridgeApi, "warmChat").mockResolvedValue(true);
    await act(async () => { for (const id of UNTITLED) await bridgeApi.stopSession(id); });
    await click(untitledRow()!);
    await staysOpen();
    expect(warm).not.toHaveBeenCalled();
    await type("carry on");
    expect(warm).toHaveBeenCalledTimes(1);
  }, 15_000);

  it("continues in one click, sends once, and leaves the draft in the composer alone", async () => {
    await openCutOffChat();
    await type("Also rename the table to event_ledger.");
    // Never answered, so the demo chat stays cut off for the test below.
    const start = vi.spyOn(bridgeApi, "startChatSession").mockReturnValue(new Promise(() => undefined));
    const button = sendNow()!;
    await click(button);
    await click(button);
    await settle(8);
    expect(start).toHaveBeenCalledTimes(1);
    expect(container.textContent!.split(CONTINUATION_TEXT), "one message in the transcript").toHaveLength(2);
    expect(composer()!.value).toBe("Also rename the table to event_ledger.");
  });

  it("stops saying cut off, in the transcript and the sidebar, once the person sends", async () => {
    await openCutOffChat();
    await click(continueButton()!);
    const box = composer()!;
    await act(async () => { box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
    await settle(8);
    expect(composer()!.value, "the note was sent").toBe("");
    expect(marker(), "the marker goes once a new turn starts").toBeNull();
    expect(cutOffRow(), "the chat is still in the sidebar").toBeTruthy();
    expect(cutOffRow()!.textContent).not.toContain("cut off");
    expect(cutOffRow()?.dataset.tip ?? "").not.toContain(INTERRUPTED_EXPLANATION);
  });
});
