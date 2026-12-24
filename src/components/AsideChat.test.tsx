// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { acceptApplicationChatDefaults } from "../activeTurnSettings";
import { AsideChat } from "./AsideChat";
import { asWireKind } from "../transcript/wire";
import { bridgeApi } from "../api";
import * as pathPicker from "../pathPicker";
import type { ComposerAttachment } from "../pasteAttachments";
import type { AdapterDescriptor, AgentEvent, Session } from "../types";

let container: HTMLDivElement;
let root: Root;

const aside: Session = { id: "aside-1", workspaceId: null, harness: "claude", label: "is this right?", status: "working", startedAt: "now", endedAt: null, contextPercent: null, usagePercent: null, metricSource: "estimated", providerSessionId: null, activeTurnId: "t1", model: "sonnet", requestedTier: "fast", restorationMode: "fresh", continuationFidelity: "native", title: "is this right?", kind: "direct" };

const adapters: AdapterDescriptor[] = [
  { id: "claude", label: "Claude", available: true, authState: "signed_in", version: "test", capabilities: [], sandboxModes: [], unavailableReason: null, defaultModel: "sonnet", models: [
    { id: "sonnet", label: "Sonnet", tier: "standard", defaultForTier: true },
    { id: "opus", label: "Opus", tier: "strong", defaultForTier: true },
  ] },
];

const noop = () => undefined;
const asyncNoop = async () => undefined;

async function mount(overrides: Partial<Parameters<typeof AsideChat>[0]> = {}) {
  await act(async () => root.render(
    <AsideChat
      session={aside}
      adapters={adapters}
      events={[]}
      pendingMessages={[{ text: "is this right?" }]}
      working
      onSend={asyncNoop}
      onChangeModel={noop}
      onResolve={noop}
      onPromote={noop}
      onClose={noop}
      {...overrides}
    />,
  ));
}

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.clear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

const dialog = () => document.body.querySelector<HTMLElement>('div[role="dialog"]')!;

const makeEvent = (sequence: number): AgentEvent => ({
  id: sequence, sessionId: "aside-1", sequence, protocolVersion: 1, kind: asWireKind("assistant.delta"), itemId: null, role: "assistant", status: null, title: null, text: "…", data: {}, providerMeta: {}, createdAt: "now",
});

describe("AsideChat", () => {
  // Contract: testing/feat-composer-attach-files.md.
  it("adds picked files to the draft, and leaves it alone on cancel", async () => {
    const pick = vi.spyOn(pathPicker, "pickFiles").mockResolvedValueOnce([]).mockResolvedValueOnce(["/tmp/data.json", "/tmp/my notes.md"]);
    await mount({ working: false, initialDraft: "compare" });
    const box = dialog().querySelector<HTMLTextAreaElement>("textarea")!;
    const attachFiles = () => act(async () => dialog().querySelector<HTMLButtonElement>('button[aria-label="Attach files"]')!.click());
    await attachFiles();
    expect(box.value).toBe("compare");
    await attachFiles();
    expect(pick).toHaveBeenCalledTimes(2);
    expect(box.value).toBe('compare @/tmp/data.json @"/tmp/my notes.md" ');
  });

  it("inserts an embedded skill at the cursor without sending or losing the suffix", async () => {
    const onSend = vi.fn();
    await mount({ onSend, initialDraft: "Please use /rev on this change", slashCommands: [
      { name: "review", description: "Review changes", kind: "skill", harness: "claude" },
      { name: "clear", description: "Clear context", kind: "builtin", harness: "bridge" },
    ] });
    const box = dialog().querySelector<HTMLTextAreaElement>("textarea")!;
    await act(async () => { box.focus(); box.setSelectionRange(15, 15); box.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    expect(dialog().querySelector("#aside-slash-listbox")!.textContent).toContain("/review");
    expect(dialog().querySelector("#aside-slash-listbox")!.textContent).not.toContain("/clear");
    await act(async () => box.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true })));
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
    expect(box.value).toBe("Please use /review on this change");
    expect(box.selectionStart).toBe("Please use /review ".length);
    expect(onSend).not.toHaveBeenCalled();
  });

  it("uses updated composer settings and accepts inline completion with Tab", async () => {
    const suggest = vi.spyOn(bridgeApi, "suggestCompletion").mockResolvedValue({ suggestion: " failure modes", usedFallback: false, fallbackReason: null });
    const onSend = vi.fn();
    await mount({ onSend, initialDraft: "Explain the" });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 400)); });
    expect(suggest).not.toHaveBeenCalled();
    await mount({ onSend, suggestionSettings: { configured: true, settings: { enabled: true, provider: "claude", model: "sonnet" } } });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 400)); });
    expect(suggest).toHaveBeenCalledWith("Explain the");
    const box = dialog().querySelector<HTMLTextAreaElement>("textarea")!;
    await act(async () => { box.focus(); box.setSelectionRange(box.value.length, box.value.length); box.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    await act(async () => box.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true })));
    expect(box.value).toBe("Explain the failure modes");
    expect(onSend).not.toHaveBeenCalled();
  });

  it("wears the harness's tinted mark and names the delegation", async () => {
    await mount();
    expect(dialog().getAttribute("aria-label")).toBe("Aside with Claude");
    expect(dialog().innerHTML).toContain("text-harness-claude");
    expect(dialog().textContent).toContain("is this right?");
    // The model now lives in an interactive control, followed by the aside tag.
    expect(dialog().querySelector('[aria-label="Aside model: Claude Sonnet"]')).toBeTruthy();
    expect(dialog().textContent).toContain("aside");
  });

  it("docks into its host column without a dialog, a close button, or an Escape grab", async () => {
    const onClose = vi.fn();
    await mount({ docked: true, tag: "storage", onClose: undefined });
    expect(document.body.querySelector('div[role="dialog"]')).toBeNull();
    const panel = container.querySelector<HTMLElement>('section[aria-label="Storage with Claude"]')!;
    expect(panel).toBeTruthy();
    expect(panel.querySelector('[aria-label="Storage model: Claude Sonnet"]')).toBeTruthy();
    expect(panel.querySelector('[aria-label="Close aside"]')).toBeNull();
    expect(panel.querySelector('[aria-label="Open as chat"]')).toBeTruthy();
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true })); });
    expect(onClose).not.toHaveBeenCalled();
    expect(document.activeElement).not.toBe(panel.querySelector("textarea"));
  });

  it("switches the side chat's model through its header control", async () => {
    const onChangeModel = vi.fn();
    await mount({ working: false, onChangeModel });
    const pill = dialog().querySelector<HTMLButtonElement>('[aria-label="Aside model: Claude Sonnet"]')!;
    await act(async () => { pill.click(); });
    const opus = [...dialog().querySelectorAll("button")].find(button => button.textContent?.includes("Opus"))!;
    await act(async () => { opus.click(); });
    expect(onChangeModel).toHaveBeenCalledWith("claude", "opus", null);
  });

  it("shows the aside's account and lets it switch back to the user's own login", async () => {
    const onChangeModel = vi.fn();
    const accounts = [{ harness: "claude" as const, id: "personal", label: "Personal" }];
    await mount({ working: false, onChangeModel, accounts, session: { ...aside, account: "personal" } });
    const pill = dialog().querySelector<HTMLButtonElement>('[aria-label="Aside model: Claude · Personal Sonnet"]')!;
    expect(pill.textContent).toContain("Personal");
    await act(async () => { pill.click(); });
    const group = (label: string) => dialog().querySelector<HTMLElement>(`[role="group"][aria-label="${label}"]`)!;
    expect(group("Claude · Personal").querySelector('[aria-selected="true"]')!.textContent).toContain("Sonnet");
    const own = [...group("Claude").querySelectorAll<HTMLButtonElement>('button[role="option"]')].find(button => button.textContent?.includes("Opus"))!;
    await act(async () => { own.click(); });
    expect(onChangeModel).toHaveBeenCalledWith("claude", "opus", null);
  });

  it("sets supported thinking levels for the aside independently", async () => {
    const onChangeEffort = vi.fn();
    const thinking = [{ ...adapters[0], models: adapters[0].models.map(model => ({ ...model, supportedEffortLevels: ["high", "max"] })) }];
    await mount({ working: false, adapters: thinking, onChangeEffort });
    await act(async () => dialog().querySelector<HTMLButtonElement>('[aria-label="Aside model: Claude Sonnet"]')!.click());
    await act(async () => dialog().querySelector<HTMLButtonElement>('[data-effort="max"]')!.click());
    expect(onChangeEffort).toHaveBeenCalledWith("max");
  });

  it("wears a failed model switch inside the panel, not the banner behind it", async () => {
    const onChangeModel = vi.fn(async () => { throw new Error("Wait for the current response before switching models"); });
    await mount({ working: false, onChangeModel });
    const pill = dialog().querySelector<HTMLButtonElement>('[aria-label="Aside model: Claude Sonnet"]')!;
    await act(async () => { pill.click(); });
    const opus = [...dialog().querySelectorAll("button")].find(button => button.textContent?.includes("Opus"))!;
    await act(async () => { opus.click(); });
    expect(dialog().textContent).toContain("Wait for the current response before switching models");
  });

  it("narrates a model switch in flight and locks the picker for its duration", async () => {
    await mount({ working: false, modelSwitch: { harness: "claude", label: "Opus" } });
    expect(dialog().textContent).toContain("Switching to Opus");
    const pill = dialog().querySelector<HTMLButtonElement>('[aria-label="Aside model: Claude Sonnet"]')!;
    expect(pill.getAttribute("aria-disabled")).toBe("true");
  });

  it("follows the New chats default like the main composer, and shows fallback and durable queue count", async () => {
    const setDefault = (activeTurnInput: "steer" | "queue") => acceptApplicationChatDefaults({ application: { revision: 1, defaults: { activeTurnInput } } });
    await act(async () => setDefault("steer"));
    await mount({ working: true, adapters: adapters.map(adapter => ({ ...adapter, capabilities: ["steering"] })), queuedFollowUpCount: 2 });
    expect(document.body.querySelector('button[aria-label="Steer"]')).not.toBeNull();
    await act(async () => setDefault("queue"));
    expect(document.body.querySelector('button[aria-label="Queue"]')).not.toBeNull();
    expect(document.body.textContent).toContain("2 follow-ups queued");
    await act(async () => setDefault("steer"));
    await mount({ working: true });
    expect(document.body.querySelector<HTMLButtonElement>('button[aria-label="Steer"]')!.dataset.tip).toContain("interrupts");
  });

  it("disables the model control while the aside is working", async () => {
    await mount({ working: true });
    const pill = dialog().querySelector<HTMLButtonElement>('[aria-label="Aside model: Claude Sonnet"]')!;
    expect(pill.getAttribute("aria-disabled")).toBe("true");
  });

  it("closes on Escape and on the scrim, but never from inside the panel", async () => {
    const onClose = vi.fn();
    await mount({ onClose });
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(onClose).toHaveBeenCalledTimes(1);
    const scrim = document.body.querySelector<HTMLElement>('[data-slot="dialog-backdrop"]')!;
    await act(async () => { scrim.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })); scrim.dispatchEvent(new MouseEvent("mouseup", { bubbles: true })); scrim.click(); });
    expect(onClose).toHaveBeenCalledTimes(2);
    // A click that starts inside the panel must not close it.
    await act(async () => { dialog().dispatchEvent(new MouseEvent("mousedown", { bubbles: true })); });
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("lets Escape dismiss an open model picker without tearing down the aside", async () => {
    const onClose = vi.fn();
    await mount({ working: false, onClose });
    const pill = dialog().querySelector<HTMLButtonElement>('[aria-label="Aside model: Claude Sonnet"]')!;
    await act(async () => { pill.click(); });
    expect(dialog().querySelector(".u-glass-popover")).toBeTruthy();
    await act(async () => { pill.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
    expect(dialog().querySelector(".u-glass-popover")).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    // The next Escape, with no picker in the way, closes the panel as before.
    await act(async () => { pill.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("promotes through its header button", async () => {
    const onPromote = vi.fn();
    await mount({ onPromote });
    const promote = [...document.body.querySelectorAll("button")].find(button => button.textContent?.includes("Open as chat"))!;
    await act(async () => { promote.click(); });
    expect(onPromote).toHaveBeenCalledTimes(1);
  });

  it("sends a follow-up on Enter and clears the box", async () => {
    const onSend = vi.fn(async () => undefined);
    await mount({ onSend });
    const box = document.body.querySelector<HTMLTextAreaElement>("textarea")!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!;
      setter.call(box, "and the failure mode?");
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    expect(onSend).toHaveBeenCalledWith("and the failure mode?", []);
    expect(box.value).toBe("");
  });

  it("blocks duplicate delivery and restores the full draft when sending fails", async () => {
    let rejectSend: ((reason: Error) => void) | undefined;
    const onSend = vi.fn(() => new Promise<void>((_resolve, reject) => { rejectSend = reject; }));
    await mount({ working: false, onSend });
    const box = document.body.querySelector<HTMLTextAreaElement>("textarea")!;
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!;
    await act(async () => {
      setter.call(box, "keep this retry");
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });

    const file = new File(["fake-image-bytes"], "retry.png", { type: "image/png" });
    const pasteEvent = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(pasteEvent, "clipboardData", {
      value: { items: [{ kind: "file", type: "image/png", getAsFile: () => file }] },
    });
    await act(async () => { box.dispatchEvent(pasteEvent); });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });

    await act(async () => {
      box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(dialog().querySelector('[role="status"][aria-label="Sending"]')).not.toBeNull();
    await act(async () => {
      setter.call(box, "queued follow-up");
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(dialog().textContent).toContain("1 follow-up queued");

    await act(async () => { rejectSend?.(new Error("provider refused the send")); });
    expect(box.value, "the queued words come back too").toBe("keep this retry\n\nqueued follow-up");
    expect(document.body.querySelectorAll("img")).toHaveLength(1);
    expect(dialog().textContent).toContain("Provider refused the send.");
  });

  it("puts back only what was not delivered, ahead of what was typed since", async () => {
    let deliverFirst!: () => void;
    const onSend = vi.fn<(text: string, attachments?: ComposerAttachment[]) => Promise<void>>()
      .mockImplementationOnce(() => new Promise<void>(resolve => { deliverFirst = resolve; }))
      .mockImplementationOnce(async () => { throw new Error("provider refused the send"); });
    await mount({ working: false, onSend });
    const box = document.body.querySelector<HTMLTextAreaElement>("textarea")!;
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!;
    const type = (text: string) => act(async () => { setter.call(box, text); box.dispatchEvent(new Event("input", { bubbles: true })); });
    const enter = () => act(async () => { box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
    for (const text of ["one", "two", "three"]) { await type(text); await enter(); }
    await type("four");
    await act(async () => deliverFirst());
    expect(onSend.mock.calls.map(([text]) => text)).toEqual(["one", "two"]);
    expect(box.value).toBe("two\n\nthree\n\nfour");
  });

  it("stops its own turn, and says so while the stop is on its way", async () => {
    const onStop = vi.fn();
    await mount({ working: true, onStop });
    await act(async () => dialog().querySelector<HTMLButtonElement>('button[aria-label="Stop"]')!.click());
    expect(onStop).toHaveBeenCalledTimes(1);
    await mount({ working: true, onStop, stopping: true });
    expect(dialog().querySelector('button[aria-label="Stopping"]')).not.toBeNull();
  });

  it("leaves the Enter and Escape of an input method alone", async () => {
    const onSend = vi.fn(asyncNoop);
    const onClose = vi.fn();
    await mount({ working: false, onSend, onClose, initialDraft: "かんじ" });
    const box = dialog().querySelector<HTMLTextAreaElement>("textarea")!;
    await act(async () => { box.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true })); });
    for (const key of ["Enter", "Escape"]) {
      await act(async () => { box.dispatchEvent(new KeyboardEvent("keydown", { key, keyCode: 229, bubbles: true, cancelable: true })); });
    }
    expect(onSend).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(box.value).toBe("かんじ");
  });

  it("completes an @ mention in the middle of a message and keeps the rest", async () => {
    await mount({ working: false, workspaceFiles: ["src/App.tsx"], initialDraft: "compare @App with the old one" });
    const box = dialog().querySelector<HTMLTextAreaElement>("textarea")!;
    const caret = "compare @App".length;
    await act(async () => { box.focus(); box.setSelectionRange(caret, caret); box.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    expect(dialog().querySelector("#aside-file-mention-listbox")).not.toBeNull();
    await act(async () => box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
    expect(box.value).toBe("compare @src/App.tsx with the old one");
    expect(box.selectionStart).toBe("compare @src/App.tsx ".length);
  });

  it("delivers attachments pasted onto a queued follow-up", async () => {
    let resolveSend: (() => void) | undefined;
    const onSend = vi.fn((_text: string, _attachments?: ComposerAttachment[]) => new Promise<void>(resolve => { resolveSend = resolve; }));
    await mount({ working: false, onSend });
    const box = document.body.querySelector<HTMLTextAreaElement>("textarea")!;
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!;

    await act(async () => {
      setter.call(box, "first send");
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    expect(onSend).toHaveBeenCalledTimes(1);

    await act(async () => {
      setter.call(box, "queued with image");
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const file = new File(["queued-image-bytes"], "queued.png", { type: "image/png" });
    const pasteEvent = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(pasteEvent, "clipboardData", {
      value: { items: [{ kind: "file", type: "image/png", getAsFile: () => file }] },
    });
    await act(async () => { box.dispatchEvent(pasteEvent); });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
    expect(document.body.querySelectorAll("img")).toHaveLength(1);

    await act(async () => {
      box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(dialog().textContent).toContain("1 follow-up queued");
    expect(document.body.querySelectorAll("img")).toHaveLength(0);

    await act(async () => { resolveSend?.(); });
    expect(onSend).toHaveBeenCalledTimes(2);
    const [, queuedAttachments] = onSend.mock.calls[1];
    expect(onSend.mock.calls[1][0]).toBe("queued with image");
    expect(queuedAttachments).toHaveLength(1);
    expect(queuedAttachments![0].mediaType).toBe("image/png");
  });

  it("routes an approval inside the panel through the aside's resolver", async () => {
    const onResolve = vi.fn();
    await mount({
      onResolve,
      events: [{ id: 7, sessionId: "aside-1", sequence: 7, protocolVersion: 1, kind: asWireKind("approval.requested"), itemId: null, role: null, status: "pending", title: "Run bun test", text: "bun test", data: {}, providerMeta: {}, createdAt: "now" }],
    });
    const approve = [...document.body.querySelectorAll("button")].find(button => /approve|allow|accept/i.test(button.textContent ?? ""))!;
    expect(approve).toBeTruthy();
    await act(async () => { approve.click(); });
    expect(onResolve).toHaveBeenCalled();
    expect(onResolve.mock.calls[0][0]).toBe(7);
  });

  it("attaches a pasted image as a removable chip and sends it with the message", async () => {
    const onSend = vi.fn(async (_text: string, _attachments?: ComposerAttachment[]) => undefined);
    await mount({ onSend });
    const box = document.body.querySelector<HTMLTextAreaElement>("textarea")!;

    const file = new File(["fake-image-bytes"], "shot.png", { type: "image/png" });
    const items = [{ kind: "file", type: "image/png", getAsFile: () => file }];
    const pasteEvent = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(pasteEvent, "clipboardData", { value: { items } });
    await act(async () => { box.dispatchEvent(pasteEvent); });
    // Let the FileReader promise resolve into attachment state.
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });

    expect(document.body.querySelectorAll("img")).toHaveLength(1);
    expect(document.body.querySelector<HTMLButtonElement>('button[aria-label="Remove attached image"]')).toBeTruthy();

    await act(async () => {
      box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    expect(onSend).toHaveBeenCalledTimes(1);
    const [text, attachments] = onSend.mock.calls[0];
    expect(text).toBe("");
    expect(attachments).toHaveLength(1);
    expect(attachments![0].mediaType).toBe("image/png");
    // The chip clears once the send that carried it has gone out.
    expect(document.body.querySelectorAll("img")).toHaveLength(0);
  });

  it("offers the same @ mention typeahead as the main composer", async () => {
    await mount({ workspaceFiles: ["src/App.tsx", "src/api.ts"] });
    const box = document.body.querySelector<HTMLTextAreaElement>("textarea")!;
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!;
    await act(async () => {
      setter.call(box, "@App");
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const listbox = dialog().querySelector<HTMLElement>("#aside-file-mention-listbox")!;
    expect(listbox.textContent).toContain("Files");
    expect(listbox.textContent).toContain("matching “App”");
    const option = listbox.querySelector<HTMLElement>("#aside-file-mention-option-0")!;
    expect(option.dataset.tip).toBe("src/App.tsx");
    expect(option.querySelector("[data-mention-name]")!.textContent).toBe("App.tsx");
    expect(option.querySelector("[data-mention-folder]")!.textContent).toBe("src");
    await act(async () => {
      box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    expect(box.value).toBe("@src/App.tsx ");
  });

  it("says once when an @ mention begins, and again for the next one", async () => {
    const onMentionStart = vi.fn();
    await mount({ onMentionStart });
    const box = document.body.querySelector<HTMLTextAreaElement>("textarea")!;
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!;
    const type = (text: string) => act(async () => { setter.call(box, text); box.dispatchEvent(new Event("input", { bubbles: true })); });
    await type("see ");
    expect(onMentionStart).not.toHaveBeenCalled();
    await type("see @");
    await type("see @Ap");
    expect(onMentionStart).toHaveBeenCalledTimes(1);
    await type("see it");
    await type("see it @");
    expect(onMentionStart).toHaveBeenCalledTimes(2);
  });

  it("marks a file the side chat already changed, and Tab still inserts the row", async () => {
    const edit: AgentEvent = {
      id: 40, sessionId: "aside-1", sequence: 40, protocolVersion: 1, kind: asWireKind("file_change.completed"), itemId: "edit-1", role: null, status: "completed",
      title: "api.ts", text: null, data: { path: "src/api.ts", additions: 2, deletions: 1 }, providerMeta: {}, createdAt: "now",
    };
    // Another chat's edit to App.tsx is not this chat's change.
    const elsewhere: AgentEvent = { ...edit, id: 41, sequence: 41, sessionId: "other-chat", itemId: "edit-2", data: { path: "src/App.tsx" } };
    await mount({ workspaceFiles: ["src/App.tsx", "src/api.ts"], events: [edit, elsewhere] });
    const box = document.body.querySelector<HTMLTextAreaElement>("textarea")!;
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!;
    await act(async () => {
      setter.call(box, "@a");
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const options = [...dialog().querySelectorAll<HTMLElement>('#aside-file-mention-listbox [role="option"]')];
    const marks = Object.fromEntries(options.map(option => [option.dataset.tip, option.querySelector("[data-mention-change]")?.textContent ?? null]));
    expect(marks).toEqual({ "src/App.tsx": null, "src/api.ts": "M" });
    await act(async () => {
      box.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
    });
    await act(async () => {
      box.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }));
    });
    expect(box.value).toBe(`@${options[1].dataset.tip} `);
  });

  it("completes slash tokens without sending, and never offers a $harness shortcut", async () => {
    const onSend = vi.fn(async () => undefined);
    await mount({
      onSend,
      slashCommands: [{ name: "review", description: "Review the current change", harness: "claude", kind: "prompt" }],
    });
    const box = document.body.querySelector<HTMLTextAreaElement>("textarea")!;
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!;
    await act(async () => {
      setter.call(box, "/rev");
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(dialog().textContent).toContain("Commands & skills");
    await act(async () => {
      box.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }));
    });
    expect(box.value).toBe("/review ");
    expect(onSend).not.toHaveBeenCalled();

    // The aside is pinned to its harness: typing `$` must not offer "talk to a
    // harness directly" — completing that token used to insert `$claude` text
    // that was then delivered to the pinned harness as a literal message.
    await act(async () => {
      setter.call(box, "$cl");
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(dialog().textContent).not.toContain("Talk to a harness directly");
    // A side chat cannot open a side chat: Bridge's own commands stay out of
    // the aside picker even when the host catalog carries them.
    await act(async () => {
      setter.call(box, "/bt");
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(dialog().textContent).not.toContain("/btw");
  });

  it("polls the forest by digest instead of refetching the full snapshot on every streamed event", async () => {
    const forestSpy = vi.spyOn(bridgeApi, "sessionForest");
    const digestSpy = vi.spyOn(bridgeApi, "sessionForestDigest");
    await mount({ events: [] });
    // Let the initial digest -> full-snapshot chain settle.
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
    expect(forestSpy).toHaveBeenCalledTimes(1);
    expect(digestSpy).toHaveBeenCalledTimes(1);

    // A burst of streamed frames for the same session, same as a turn in
    // flight growing the live event list on every chunk. The old effect kept
    // `ownEvents.length` in its deps and refetched the whole snapshot on
    // each one; the digest-gated poll must not.
    for (let sequence = 1; sequence <= 5; sequence += 1) {
      const events = Array.from({ length: sequence }, (_, index) => makeEvent(index));
      await mount({ events });
    }
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });

    expect(forestSpy).toHaveBeenCalledTimes(1);
    expect(digestSpy).toHaveBeenCalledTimes(1);
  });

  // The floating aside renders in a dialog portal, outside the select-none app
  // shell, so it carries its own opt-out; the transcript and composer opt back in.
  it("keeps the floating aside's chrome out of text selection, but not its composer", async () => {
    await mount();
    const popup = dialog();
    expect(popup.classList.contains("select-none")).toBe(true);
    const box = popup.querySelector("textarea")!;
    expect(box.classList.contains("select-none")).toBe(false);
    expect(box.classList.contains("select-text")).toBe(true);
  });
});
