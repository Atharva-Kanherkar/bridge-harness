// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";
import { bridgeApi } from "./api";
import { acceptApplicationChatDefaults, resetActiveTurnInputForTests } from "./activeTurnSettings";

const writeActiveTurnInput = (activeTurnInput: "steer" | "queue") => acceptApplicationChatDefaults({ application: { revision: 1, defaults: { activeTurnInput } } });
import { chordLabel } from "./keymap";
import { DRAFTS_KEY } from "./composerDrafts";
import type { ComposerAttachment } from "./pasteAttachments";

// jsdom has no IndexedDB.
const savedImages = vi.hoisted(() => new Map<string, ComposerAttachment>());
vi.mock("./draftImages", () => ({
  indexedDbDraftImages: () => ({
    save: async (key: string, attachment: ComposerAttachment) => { savedImages.set(key, attachment); },
    load: async (keys: string[]) => new Map(keys.flatMap(key => savedImages.has(key) ? [[key, savedImages.get(key)!] as const] : [])),
    remove: async (keys: string[]) => { for (const key of keys) savedImages.delete(key); },
    keys: async () => [...savedImages.keys()],
  }),
}));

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

// jsdom has no Web Animations API; Base UI's dialog asks for running
// animations when it closes.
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

// One composer used to serve every chat: a half-written message or a pasted
// image followed the user into whichever chat they opened next, and a failed
// send put its words back over whatever had been typed since. These tests hold
// each chat to its own draft.

if (typeof Element !== "undefined" && !Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = () => {};

let container: HTMLDivElement;
let root: Root;

async function settle(rounds = 6) {
  for (let i = 0; i < rounds; i++) {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  }
}

// Sidebar chat rows, by position: the two demo chats share a title.
const chatRows = () => [...container.querySelectorAll<HTMLButtonElement>('button[data-tip*=" — "]')]
  .filter(row => !(row.dataset.tip ?? "").startsWith("Usage"));
/** The chat composer, not a worker's steer box or the welcome composer. */
const composer = () => [...container.querySelectorAll<HTMLTextAreaElement>("textarea")]
  .find(field => field.placeholder.startsWith("Message Bridge") || field.placeholder.startsWith("Send a follow-up"));

async function click(element: Element) {
  await act(async () => { element.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
  await settle(2);
}

async function open(index: number) {
  await click(chatRows()[index]);
  expect(composer(), `chat ${index} has a chat composer`).toBeTruthy();
}

async function type(text: string, box = composer()!) {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!;
    setter.call(box, text);
    box.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function pressEnter(box = composer()!) {
  await act(async () => { box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
  await settle(1);
}

async function pasteImage(name: string, box = composer()!) {
  const file = new File([`bytes-of-${name}`], name, { type: "image/png" });
  const pasteEvent = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(pasteEvent, "clipboardData", {
    value: { items: [{ kind: "file", type: "image/png", getAsFile: () => file }] },
  });
  await act(async () => { box.dispatchEvent(pasteEvent); });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
}

const attachedImages = () => [...container.querySelectorAll<HTMLImageElement>("img")]
  .filter(img => img.src.startsWith("data:image/png") && img.closest("form, [data-composer], .u-glass") !== null);

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

/** Two chats that each have the chat composer, by sidebar position. */
const chatA = 0;
const chatB = 1;

beforeAll(async () => {
  vi.stubGlobal("ResizeObserver", MockResizeObserver);
  await bridgeApi.resetModelProfiles();
});

beforeEach(async () => {
  resetActiveTurnInputForTests();
  acceptApplicationChatDefaults({ application: { revision: 0, defaults: {} } });
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  savedImages.clear();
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
  expect(chatRows().length, "the mock workspace has two chats").toBeGreaterThanOrEqual(2);
});

afterEach(() => {
  vi.restoreAllMocks();
  act(() => root?.unmount());
  container?.remove();
});

describe("drafts belong to their chat", () => {
  it("keeps a draft through A → B → A and never sends it from B", async () => {
    await open(chatA);
    await type("draft for A");
    await open(chatB);
    expect(composer()!.value, "B never had a draft").toBe("");

    const submit = vi.spyOn(bridgeApi, "submitInput");
    await type("y");
    await pressEnter();
    await settle(6);
    expect(submit).toHaveBeenCalledOnce();
    const [sessionB, text, sent] = submit.mock.calls[0];
    expect(text).toBe("y");
    expect(sent ?? []).toHaveLength(0);

    await open(chatA);
    expect(composer()!.value).toBe("draft for A");
    // And the chat it went to was B, not A.
    const prepare = vi.spyOn(bridgeApi, "prepareTurn");
    await pressEnter();
    await settle(4);
    expect(prepare).toHaveBeenCalledOnce();
    expect(prepare.mock.calls[0][0]).not.toBe(sessionB);
  });

  it("keeps a pasted image with its chat", async () => {
    await open(chatA);
    await pasteImage("a.png");
    const inA = composer()!.closest("form")?.querySelectorAll("img").length ?? attachedImages().length;
    expect(inA, "the image is on A's composer").toBeGreaterThan(0);

    const submit = vi.spyOn(bridgeApi, "submitInput");
    await open(chatB);
    const inB = composer()!.closest("form")?.querySelectorAll("img").length ?? 0;
    expect(inB, "B's composer has no image").toBe(0);
    await type("words only");
    await pressEnter();
    await settle(6);
    expect(submit).toHaveBeenCalledOnce();
    expect(submit.mock.calls[0][2] ?? []).toHaveLength(0);

    await open(chatA);
    const back = composer()!.closest("form")?.querySelectorAll("img").length ?? 0;
    expect(back, "the image came back with A").toBe(inA);
  });
});

describe("a send that finishes later takes only what it sent", () => {
  it("keeps an image pasted while a $harness shortcut is still opening its aside", async () => {
    await open(chatA);
    // Creation answers 300 ms late: long enough to paste while it is open.
    const realCreate = bridgeApi.createAsideChat;
    vi.spyOn(bridgeApi, "createAsideChat").mockImplementation(async (...args) => {
      const created = await realCreate(...args);
      return new Promise(resolve => setTimeout(() => resolve(created), 300));
    });
    await type("$claude review this");
    await pressEnter();
    await pasteImage("late.png");
    const imagesNow = () => composer()!.closest("form")?.querySelectorAll("img").length ?? 0;
    expect(imagesNow(), "the late image is on the composer").toBe(1);

    await act(async () => { await new Promise(resolve => setTimeout(resolve, 400)); });
    await settle(6);
    expect(bridgeApi.createAsideChat).toHaveBeenCalledOnce();
    expect(composer()!.value, "the shortcut's words were used").toBe("");
    expect(imagesNow(), "the image pasted after submit stays").toBe(1);
  });
});

describe("a follow-up sent while the chat works", () => {
  it("keeps one bubble that says it is queued once the backend acknowledges it", async () => {
    // Queue is chosen explicitly: every provider can now be steered. The
    // queued row is published before submitInput even returns, so the
    // optimistic bubble hands over at once.
    await act(async () => writeActiveTurnInput("queue"));
    const working = chatRows().findIndex(row => row.textContent?.includes("working"));
    expect(working, "the demo has a working chat").toBeGreaterThanOrEqual(0);
    await open(working);
    expect([...container.querySelectorAll("button")].some(button => button.textContent?.trim() === "Queue"), "the chat is mid-turn").toBe(true);
    await type("then run the linter");
    await pressEnter();
    await settle(6);
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 600)); });
    const transcript = container.querySelector("[data-conversation-content]")!;
    expect(transcript.textContent!.split("then run the linter").length - 1, "one bubble").toBe(1);
    expect(transcript.textContent).toContain("Queued · sent when this step finishes");
  });
});

describe("the chat composer's tooltips name the keys for the turn", () => {
  const submitTip = () => container.querySelector<HTMLButtonElement>('[data-composer-frame] button[type="submit"]')?.dataset.tip;
  const stopTip = () => container.querySelector<HTMLButtonElement>('[data-composer-frame] button[aria-label="Stop"]')?.dataset.tip;

  it("names Steer and Stop while a turn runs, Queue when the chat queues, and Send once idle", async () => {
    const working = chatRows().findIndex(row => row.textContent?.includes("working") && !row.textContent?.includes("agent"));
    expect(working, "the demo has a chat mid-turn").toBeGreaterThanOrEqual(0);
    await open(working);
    expect(submitTip()).toMatch(/^Steer \(↵\)\. /);
    expect(stopTip()).toBe(`Stop (${chordLabel("interrupt-turn")} or Esc twice)`);

    await act(async () => writeActiveTurnInput("queue"));
    await settle(2);
    expect(submitTip()).toMatch(/^Queue \(↵\)\. /);

    const idle = chatRows().findIndex(row => !row.textContent?.includes("working"));
    expect(idle, "the demo has an idle chat").toBeGreaterThanOrEqual(0);
    await open(idle);
    expect(submitTip()).toBe("Send (↵). New line (⇧↵)");
    expect(container.querySelector("[data-composer-keys]")).toBeNull();
  });
});

describe("Escape twice stops the running turn", () => {
  const hint = () => container.querySelector("[data-composer-frame]")!.textContent!.includes("Press Esc again to stop");
  const escape = () => act(async () => { composer()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });

  it("says so after the first press, stops on the second and keeps the draft", async () => {
    const interrupt = vi.spyOn(bridgeApi, "interruptTurn").mockResolvedValue();
    const working = chatRows().findIndex(row => row.textContent?.includes("working") && !row.textContent?.includes("agent"));
    await open(working);
    await type("still writing this");
    await escape();
    expect(hint()).toBe(true);
    expect(interrupt).not.toHaveBeenCalled();
    await escape();
    expect(interrupt).toHaveBeenCalledTimes(1);
    expect(hint()).toBe(false);
    expect(composer()!.value).toBe("still writing this");
  });

  it("closes the slash menu first, without counting that press", async () => {
    const interrupt = vi.spyOn(bridgeApi, "interruptTurn").mockResolvedValue();
    const working = chatRows().findIndex(row => row.textContent?.includes("working") && !row.textContent?.includes("agent"));
    await open(working);
    await type("/");
    expect(container.querySelector("#slash-listbox")).not.toBeNull();
    await escape();
    expect(container.querySelector("#slash-listbox")).toBeNull();
    expect(hint()).toBe(false);
    await escape();
    expect(hint()).toBe(true);
    expect(interrupt).not.toHaveBeenCalled();
  });

  it("does nothing in an idle chat", async () => {
    const interrupt = vi.spyOn(bridgeApi, "interruptTurn").mockResolvedValue();
    await open(chatRows().findIndex(row => !row.textContent?.includes("working")));
    await escape();
    await escape();
    expect(hint()).toBe(false);
    expect(interrupt).not.toHaveBeenCalled();
  });
});

describe("a failed send never overwrites or loses the user's words", () => {
  it("puts the failed words ahead of what was typed while it failed", async () => {
    await open(chatA);
    const held = deferred<{ text: string; interceptions: [] }>();
    vi.spyOn(bridgeApi, "prepareTurn").mockReturnValue(held.promise);
    await type("prev");
    await pressEnter();
    expect(composer()!.value).toBe("");
    await type("next");

    await act(async () => { held.reject(new Error("daemon went away")); });
    await settle(4);
    expect(composer()!.value).toBe("prev\n\nnext");
  });

  it("returns the words to the chat they came from when another chat is open", async () => {
    await open(chatA);
    const held = deferred<{ text: string; interceptions: [] }>();
    vi.spyOn(bridgeApi, "prepareTurn").mockReturnValue(held.promise);
    await type("prev");
    await pressEnter();

    await open(chatB);
    await type("typing in B");
    await act(async () => { held.reject(new Error("daemon went away")); });
    await settle(4);
    expect(composer()!.value, "B's composer is untouched").toBe("typing in B");

    await open(chatA);
    expect(composer()!.value).toBe("prev");
  });

  it("does not hand a delivered local command back when only the refresh failed", async () => {
    await open(chatA);
    const submit = vi.spyOn(bridgeApi, "submitInput");
    vi.spyOn(bridgeApi, "prepareTurn").mockResolvedValue({ text: "/usage", interceptions: [] });
    vi.spyOn(bridgeApi, "state").mockRejectedValue(new Error("refresh failed"));
    await type("/usage");
    // Discovery owns the first Enter; dismiss it to submit the bare command.
    await act(async () => { composer()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
    await pressEnter();
    await settle(6);
    expect(submit).toHaveBeenCalledOnce();
    expect(composer()!.value, "nothing to send twice").toBe("");
    expect(container.textContent).toContain("Refresh failed.");
  });

  it("a sign-in failure restores ahead of newer typing and offers the retry", async () => {
    await open(chatA);
    const held = deferred<{ text: string; interceptions: [] }>();
    const prepare = vi.spyOn(bridgeApi, "prepareTurn").mockReturnValueOnce(held.promise);
    await type("prev");
    await pressEnter();
    await type("next");
    await act(async () => { held.reject(new Error("Not logged in · Please run /login")); });
    await settle(4);
    expect(composer()!.value).toBe("prev\n\nnext");
    expect(prepare).toHaveBeenCalledOnce();
    expect(document.body.textContent).toContain("Sign in to");
  });
});

const byLabel = (label: string) => container.querySelector<HTMLElement>(`[aria-label="${label}"]`);
/** The new-chat screen's box: the only one that is not a chat's. */
const welcome = () => composer() ? undefined : container.querySelector<HTMLTextAreaElement>("textarea") ?? undefined;
const newChat = () => click(byLabel("New Chat")!);
const newChatRow = () => container.querySelector("[data-sidebar-new-chat-draft]");
const imagesIn = (box: HTMLTextAreaElement) => box.closest("form")?.querySelectorAll("img").length ?? 0;
const savedFile = () => localStorage.getItem(DRAFTS_KEY) ?? "";

/** Close the window and open it again on the same device. */
async function restart() {
  act(() => root.unmount());
  root = createRoot(container);
  await act(async () => root.render(<App />));
  await settle();
}

describe("an unsent new chat", () => {
  it("keeps its words and image while other chats are open", async () => {
    await newChat();
    await type("plan the release", welcome()!);
    await pasteImage("a.png", welcome()!);
    const images = imagesIn(welcome()!);
    expect(images).toBeGreaterThan(0);
    expect(newChatRow(), "no row while it is on screen").toBeNull();

    await open(chatA);
    expect(composer()!.value).toBe("");
    expect(newChatRow()?.textContent).toContain("plan the release");
    await newChat();
    expect(welcome()!.value).toBe("plan the release");
    expect(imagesIn(welcome()!)).toBe(images);
  });

  it("opens from its row, and is gone once discarded", async () => {
    await newChat();
    await type("plan the release", welcome()!);
    await open(chatA);
    await click(newChatRow()!.querySelector("button")!);
    expect(welcome()!.value).toBe("plan the release");
    await open(chatA);
    await click(byLabel("Discard draft")!);
    expect(newChatRow()).toBeNull();
    await newChat();
    expect(welcome()!.value).toBe("");
    expect(savedFile()).toBe("");
  });

  it("leaves nothing behind once it is sent", async () => {
    await newChat();
    await type("send this one", welcome()!);
    await pressEnter(welcome()!);
    await settle(8);
    expect(composer(), "the created chat is open").toBeTruthy();
    expect(newChatRow()).toBeNull();
    expect(savedFile()).not.toContain("send this one");
    await newChat();
    expect(welcome()!.value).toBe("");
  });

  it("never saves incognito words", async () => {
    await newChat();
    await click(byLabel("New incognito chat")!);
    await type("private words", welcome()!);
    await settle(2);
    await open(chatA);
    await act(async () => { window.dispatchEvent(new Event("pagehide")); });
    expect(newChatRow()).toBeNull();
    expect(savedFile()).not.toContain("private words");
    await newChat();
    expect(welcome()!.value).toBe("");
  });

  it("takes the words out of the saved draft when its screen turns incognito", async () => {
    await newChat();
    await type("on second thought", welcome()!);
    await act(async () => { window.dispatchEvent(new Event("pagehide")); });
    expect(savedFile()).toContain("on second thought");
    await click(byLabel("New incognito chat")!);
    expect(welcome()!.value).toBe("on second thought");
    await act(async () => { window.dispatchEvent(new Event("pagehide")); });
    expect(savedFile()).not.toContain("on second thought");
    await click(byLabel("New incognito chat")!);
    expect(welcome()!.value, "leaving incognito keeps them").toBe("on second thought");
    await act(async () => { window.dispatchEvent(new Event("pagehide")); });
    expect(savedFile()).toContain("on second thought");
  });
});

describe("after a restart", () => {
  it("brings back the open chat's draft, another chat's, and the new chat's", async () => {
    await newChat();
    await type("a new idea", welcome()!);
    await pasteImage("a.png", welcome()!);
    const images = imagesIn(welcome()!);
    await open(chatA);
    await type("half of A");
    await open(chatB);
    await type("half of B");
    await restart();

    expect(container.querySelectorAll("[data-sidebar-draft]").length).toBeGreaterThan(0);
    await open(chatA);
    expect(composer()!.value).toBe("half of A");
    await open(chatB);
    expect(composer()!.value).toBe("half of B");
    await newChat();
    expect(welcome()!.value).toBe("a new idea");
    expect(imagesIn(welcome()!)).toBe(images);
  });

  it("does not bring back a sent message", async () => {
    await open(chatA);
    await type("already sent");
    await pressEnter();
    await settle(6);
    await restart();
    await open(chatA);
    expect(composer()!.value).toBe("");
  });

  it("brings back the words of a send that failed", async () => {
    await open(chatA);
    vi.spyOn(bridgeApi, "prepareTurn").mockRejectedValue(new Error("daemon went away"));
    await type("try again");
    await pressEnter();
    await settle(4);
    expect(composer()!.value).toBe("try again");
    await restart();
    await open(chatA);
    expect(composer()!.value).toBe("try again");
  });
});
