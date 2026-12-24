// @vitest-environment jsdom
import { act, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ComposerHarnessLabel, ComposerPill, type ComposerPillProps } from "./ComposerPill";
import { voiceProviderLabel } from "../voiceDictation";

// The composer is the user's only steering wheel over a working agent, so the
// coverage here is about what its controls *do*, not how they look: attaching
// is one control, and a draft is never collateral damage.

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.append(container);
  act(() => {
    root = createRoot(container);
  });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const props = (overrides: Partial<ComposerPillProps> = {}): ComposerPillProps => ({
  value: "",
  onChange: () => {},
  onSubmit: () => {},
  ...overrides,
});

function render(overrides: Partial<ComposerPillProps> = {}) {
  act(() => root.render(<ComposerPill {...props(overrides)} />));
}

const attach = () => container.querySelector<HTMLButtonElement>('button[aria-label="Attach images"]');
const textarea = () => container.querySelector<HTMLTextAreaElement>("textarea")!;
const stop = () => container.querySelector<HTMLButtonElement>('button[aria-label="Stop"]');

describe("ComposerPill", () => {
  it("shows focus with the caret alone: the pill itself does not change", () => {
    render();
    const pill = container.querySelector("[data-composer-frame] form")!;
    expect(pill.className).toContain("border-composer-border");
    expect(pill.className).not.toMatch(/focus/);
  });

  // Contract: testing/feat-composer-shell-mode.md §Shell mode.
  it("shows shell mode for a leading ! and runs with Run, never a bare !", () => {
    const onSubmit = vi.fn();
    render({ value: "!git status", shell: { folder: "harness" }, onSubmit });
    const hint = container.querySelector("[data-shell-mode]");
    expect(hint?.textContent).toContain("Shell");
    expect(hint?.textContent).toContain("Runs in harness");
    expect(container.querySelector('button[aria-label="Run"]')).not.toBeNull();
    act(() => textarea().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    expect(onSubmit).toHaveBeenCalledTimes(1);

    render({ value: "!", shell: { folder: "harness" }, onSubmit });
    expect(container.querySelector<HTMLButtonElement>('button[aria-label="Run"]')?.disabled).toBe(true);
    act(() => textarea().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it("has no shell mode without a leading ! or on a surface that does not run commands", () => {
    render({ value: "git status!", shell: { folder: "harness" } });
    expect(container.querySelector("[data-shell-mode]")).toBeNull();
    expect(container.querySelector('button[aria-label="Send"]')).not.toBeNull();
    render({ value: "!git status" });
    expect(container.querySelector("[data-shell-mode]")).toBeNull();
    expect(container.querySelector('button[aria-label="Send"]')).not.toBeNull();
  });

  it("uploads selected images without changing the draft", () => {
    const onAttachFiles = vi.fn();
    const onChange = vi.fn();
    render({ value: "describe these", onAttachFiles, onChange });
    const file = new File(["png"], "test.png", { type: "image/png" });
    const input = container.querySelector<HTMLInputElement>('input[type="file"]')!;
    Object.defineProperty(input, "files", { value: [file] });
    act(() => input.dispatchEvent(new Event("change", { bubbles: true })));
    expect(onAttachFiles).toHaveBeenCalledWith([file]);
    expect(onChange).not.toHaveBeenCalled();
    expect(textarea().value).toBe("describe these");
    expect(input.value).toBe("");
  });

  // A second, generic attach control used to sit beside the paperclip: one
  // surface showed two paperclips, the others a paperclip and a bare `+`. The
  // attach affordance is singular now, and only present when the surface takes
  // attachments at all.
  it("offers exactly one attach control, and none without a handler", () => {
    render({ onAttachFiles: () => {} });
    expect(container.querySelectorAll('button[aria-label="Attach images"]').length).toBe(1);

    render({});
    expect(attach()).toBeNull();
  });

  // Contract: testing/feat-composer-attach-files.md.
  it("goes straight to the owner's file dialog when the surface has one", () => {
    const onPickFiles = vi.fn();
    const onChange = vi.fn();
    render({ value: "explain this", onAttachFiles: () => {}, onPickFiles, onChange });
    expect(attach()).toBeNull();
    const chooseImages = vi.spyOn(container.querySelector<HTMLInputElement>('input[type="file"]')!, "click");
    act(() => container.querySelector<HTMLButtonElement>('button[aria-label="Attach files"]')!.click());
    expect(onPickFiles).toHaveBeenCalledTimes(1);
    expect(chooseImages).not.toHaveBeenCalled();
    expect(onChange).not.toHaveBeenCalled();
  });

  it("locks attaching only while the composer itself is locked", () => {
    render({ onAttachFiles: () => {} });
    expect(attach()!.hasAttribute("aria-disabled")).toBe(false);

    render({ onAttachFiles: () => {}, disabled: true });
    expect(attach()!.getAttribute("aria-disabled")).toBe("true");
  });

  it("holds Send and shows a placeholder while an image is still being read", () => {
    const onSubmit = vi.fn();
    render({ value: "look at this", onSubmit, pendingImages: 1 });
    expect(container.querySelector('[role="status"][aria-label="Attaching images"]')).not.toBeNull();
    const send = container.querySelector<HTMLButtonElement>('button[aria-label="Send"]')!;
    expect(send.getAttribute("aria-disabled")).toBe("true");
    act(() => send.click());
    act(() => textarea().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
    expect(onSubmit).not.toHaveBeenCalled();

    render({ value: "look at this", onSubmit, pendingImages: 0 });
    act(() => textarea().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it("does not send on the Enter that ends an input method's composition", () => {
    const onSubmit = vi.fn();
    render({ value: "かんじ", onSubmit });
    act(() => textarea().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", keyCode: 229, bubbles: true, cancelable: true })));
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("says what a drop does while files are held over the chat", () => {
    render({ dropping: true });
    expect(container.textContent).toContain("Drop images to attach them");
    render({ dropping: false });
    expect(container.textContent).not.toContain("Drop images to attach them");
  });

  it("drops the submit label in a narrow composer and keeps its name", () => {
    render({ value: "go on", working: true, activeAction: "steer" });
    const submit = container.querySelector<HTMLButtonElement>('button[aria-label="Steer"]')!;
    expect(submit.querySelector("span")!.className).toBe("@max-xl/composer:hidden");
  });

  it("renders a leading control beside the attach button", () => {
    render({
      onAttachFiles: () => {},
      leading: <button type="button" aria-label="Open usage health details">ring</button>,
    });
    expect(attach()!.nextElementSibling?.getAttribute("aria-label")).toBe("Open usage health details");
  });

  it("stays editable while working, with Steer and Stop both reachable", () => {
    const onSubmit = vi.fn();
    const onStop = vi.fn();
    render({ value: "use the other API", working: true, activeAction: "steer", onSubmit, onStop });

    // The whole point: a working agent is when supervision is worth the most.
    expect(textarea().disabled).toBe(false);
    const submit = container.querySelector<HTMLButtonElement>('button[aria-label="Steer"]')!;
    expect(submit.disabled).toBe(false);
    expect(stop()).not.toBeNull();

    act(() => submit.click());
    expect(onSubmit).toHaveBeenCalledTimes(1);
    // Sending guidance must never read as cancelling the work.
    expect(onStop).not.toHaveBeenCalled();
  });

  it("keeps Stop beside a plain Send while agents run under an idle turn", () => {
    const onSubmit = vi.fn();
    const onStop = vi.fn();
    render({ value: "what did the docs worker change?", working: false, agentsWorking: true, activeAction: "queue", onSubmit, onStop });

    expect(stop()).not.toBeNull();
    // The words go to the orchestrator now, so this is a send, never a queue.
    expect(container.querySelector('button[aria-label="Queue"]')).toBeNull();
    const send = container.querySelector<HTMLButtonElement>('button[aria-label="Send"]')!;
    expect(send.disabled).toBe(false);
    act(() => send.click());
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onStop).not.toHaveBeenCalled();
  });

  it("hides Stop once nothing is running", () => {
    render({ value: "", working: false, agentsWorking: false, onStop: () => {} });
    expect(stop()).toBeNull();
  });

  it("says Queue when the provider cannot take input mid-turn", () => {
    render({ value: "also update the docs", working: true, activeAction: "queue", onStop: () => {} });

    const submit = container.querySelector<HTMLButtonElement>('button[aria-label="Queue"]')!;
    expect(submit.disabled).toBe(false);
    expect(submit.dataset.tip).toBe("Held until the current step finishes");
    expect(container.querySelector('button[aria-label="Steer"]')).toBeNull();
  });

  it("explains unsupported steering in the Queue tooltip", () => {
    render({ value: "next", working: true, activeAction: "queue", activeActionNote: "This provider cannot steer a live turn.", onStop: () => {} });
    expect(container.querySelector<HTMLButtonElement>('button[aria-label="Queue"]')!.dataset.tip).toBe("This provider cannot steer a live turn.");
  });

  it("submits on Enter during an active turn", () => {
    const onSubmit = vi.fn();
    render({ value: "steer me", working: true, activeAction: "steer", onSubmit, onStop: () => {} });

    act(() => {
      textarea().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it("locks the composer during a turn only where nothing can be submitted", () => {
    // A surface with no active-turn action keeps the old read-only behaviour, so
    // dropping `activeAction` cannot silently promise steering.
    render({ value: "draft", working: true, onStop: () => {} });

    expect(textarea().disabled).toBe(true);
    expect(container.querySelector('button[aria-label="Send"]')).toBeNull();
    expect(stop()).not.toBeNull();
  });

  it("refuses an empty submission whatever the turn is doing", () => {
    const onSubmit = vi.fn();
    render({ value: "   ", working: true, activeAction: "steer", onSubmit, onStop: () => {} });

    const submit = container.querySelector<HTMLButtonElement>('button[aria-label="Steer"]')!;
    expect(submit.getAttribute("aria-disabled")).toBe("true");
    act(() => submit.click());
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("keeps Stop reachable while working", () => {
    const onStop = vi.fn();
    render({ value: "draft", working: true, onStop });

    act(() => stop()!.click());
    expect(onStop).toHaveBeenCalledTimes(1);
  });

  it("starts dictation on key press and stops it on release", () => {
    const onVoiceStart = vi.fn();
    const onVoiceStop = vi.fn();
    render({ voiceAvailable: true, onVoiceStart, onVoiceStop });
    const mic = container.querySelector<HTMLButtonElement>('button[aria-label="Hold to dictate"]')!;

    act(() => mic.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true })));
    act(() => mic.dispatchEvent(new KeyboardEvent("keyup", { key: " ", bubbles: true })));

    expect(onVoiceStart).toHaveBeenCalledTimes(1);
    expect(onVoiceStop).toHaveBeenCalledTimes(1);
  });

  it("leaves Enter on the focused mic to the native click instead of starting dictation", () => {
    const onVoiceStart = vi.fn();
    render({ voiceAvailable: true, onVoiceStart, onVoiceStop: vi.fn() });
    const mic = container.querySelector<HTMLButtonElement>('button[aria-label="Hold to dictate"]')!;
    const event = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    act(() => { mic.dispatchEvent(event); });
    expect(onVoiceStart).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(false);
  });

  it("keeps an unavailable mic discoverable with its actual reason", () => {
    const onVoiceStart = vi.fn();
    render({ voiceAvailable: false, voiceUnavailableReason: "Start the Codex chat before dictating", onVoiceStart, onVoiceStop: vi.fn() });
    const mic = container.querySelector<HTMLButtonElement>('button[aria-label="Hold to dictate"]')!;
    expect(mic).not.toBeNull();
    expect(mic.getAttribute("aria-disabled")).toBe("true");
    expect(mic.dataset.tip).toBe("Start the Codex chat before dictating");
    act(() => mic.click());
    act(() => { mic.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, cancelable: true, button: 0 })); });
    act(() => { mic.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true })); });
    expect(onVoiceStart).not.toHaveBeenCalled();
  });

  it("never claims audio stays on this Mac when cloud dictation is active", () => {
    const label = voiceProviderLabel({
      provider: "cloud",
      cloudProvider: "deepgram",
      cloudProviders: [{
        id: "deepgram", name: "Deepgram", description: "", hasApiKey: true, streaming: true, models: [],
      }],
    });
    render({ voiceAvailable: true, voiceProviderLabel: label, onVoiceStart: vi.fn(), onVoiceStop: vi.fn() });
    const mic = container.querySelector<HTMLButtonElement>('button[aria-label="Hold to dictate"]')!;
    expect(mic.getAttribute("aria-description")).toBe("Cloud dictation · Deepgram");
    expect(mic.getAttribute("aria-description")).not.toContain("stays on this Mac");
    expect(mic.dataset.tip).not.toContain("stays on this Mac");
  });

  it("offers voice setup only when the provider needs it", () => {
    const onVoiceSetup = vi.fn();
    const recoveryButton = () => [...container.querySelectorAll("button")].find(button => /voice/.test(button.textContent ?? ""));
    render({ voiceAvailable: false, voiceUnavailableReason: "Checking dictation availability…", onVoiceStart: vi.fn(), onVoiceStop: vi.fn(), onVoiceSetup, onVoiceRetry: vi.fn() });
    expect(recoveryButton()).toBeUndefined();
    render({ voiceAvailable: false, voiceRecovery: "setup", onVoiceStart: vi.fn(), onVoiceStop: vi.fn(), onVoiceSetup, onVoiceRetry: vi.fn() });
    expect(recoveryButton()?.textContent).toBe("Set up voice");
    act(() => recoveryButton()!.click());
    expect(onVoiceSetup).toHaveBeenCalledTimes(1);
    render({ voiceAvailable: true, voiceError: "Microphone access was denied", onVoiceStart: vi.fn(), onVoiceStop: vi.fn(), onVoiceSetup, onVoiceRetry: vi.fn() });
    expect(recoveryButton()?.textContent).toBe("Retry voice");
  });

  // Contract: testing/fix-composer-zoom-overlap-1565.md §Labels collapse in tiers.
  it.each([["setup", "Set up voice"], ["retry", "Retry voice"]] as const)("turns %s voice into an icon, then nothing, as the composer narrows, keeping its name", (voiceRecovery, label) => {
    const onVoiceSetup = vi.fn();
    const onVoiceRetry = vi.fn();
    render({ voiceAvailable: false, voiceRecovery, onVoiceStart: vi.fn(), onVoiceStop: vi.fn(), onVoiceSetup, onVoiceRetry });
    const button = [...container.querySelectorAll("button")].find(node => node.textContent === label)!;
    const classes = (node: Element) => node.getAttribute("class")!.split(/\s+/);
    expect(button.getAttribute("aria-label")).toBe(label);
    expect(classes(button)).toContain("@max-sm/composer:hidden");
    expect(classes(button.querySelector("span")!)).toContain("@max-2xl/composer:hidden");
    const icon = button.querySelector("svg")!;
    expect(classes(icon)).toEqual(expect.arrayContaining(["hidden", "@max-2xl/composer:block"]));
    act(() => button.click());
    expect((voiceRecovery === "setup" ? onVoiceSetup : onVoiceRetry)).toHaveBeenCalledTimes(1);
  });

  it("truncates a chat's plain harness name instead of drawing it over the next control", () => {
    act(() => root.render(<ComposerHarnessLabel harness="claude" />));
    const label = container.querySelector<HTMLElement>("[data-composer-harness-label]")!;
    expect(label.textContent).toBe("Claude");
    expect(label.className.split(/\s+/)).toContain("min-w-0");
    expect(label.querySelector("span")!.className.split(/\s+/)).toContain("truncate");
  });

  it.each(["starting", "recording", "stopping"] as const)("protects the draft and blocks Send while %s", voiceState => {
    const onSubmit = vi.fn();
    render({ value: "original draft", voiceAvailable: true, voiceState, voicePreview: "spoken preview", onSubmit, onAttachFiles: vi.fn(), onVoiceStart: vi.fn(), onVoiceStop: vi.fn(), onVoiceCancel: vi.fn() });
    expect(textarea().value).toBe("spoken preview");
    expect(textarea().readOnly).toBe(true);
    expect(attach()!.getAttribute("aria-disabled")).toBe("true");
    expect(container.querySelector<HTMLButtonElement>('button[aria-label="Send"]')!.disabled).toBe(true);
    expect(container.textContent).not.toContain("Nothing is sent automatically");
    expect(container.querySelector('button[aria-label="Cancel dictation"]')).not.toBeNull();
    act(() => container.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("Enter finishes recording without sending and Escape cancels", () => {
    const onSubmit = vi.fn();
    const onVoiceStop = vi.fn();
    const onVoiceCancel = vi.fn();
    render({ value: "draft", voiceAvailable: true, voiceState: "recording", onSubmit, onVoiceStart: vi.fn(), onVoiceStop, onVoiceCancel });
    act(() => textarea().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
    expect(onVoiceStop).toHaveBeenCalledTimes(1);
    expect(onSubmit).not.toHaveBeenCalled();
    act(() => textarea().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
    expect(onVoiceCancel).toHaveBeenCalledTimes(1);
  });

  it("leaves Enter on Cancel dictation to the button's native activation", () => {
    const onVoiceStop = vi.fn();
    const onVoiceCancel = vi.fn();
    render({ voiceAvailable: true, voiceState: "recording", onVoiceStart: vi.fn(), onVoiceStop, onVoiceCancel });
    const cancel = container.querySelector<HTMLButtonElement>('button[aria-label="Cancel dictation"]')!;
    const key = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    act(() => cancel.dispatchEvent(key));
    expect(key.defaultPrevented).toBe(false);
    expect(onVoiceStop).not.toHaveBeenCalled();
    act(() => cancel.click());
    expect(onVoiceCancel).toHaveBeenCalledTimes(1);
  });

  it("restores writing focus after a take started with the keyboard", () => {
    render({ voiceAvailable: true, onVoiceStart: vi.fn(), onVoiceStop: vi.fn() });
    act(() => container.querySelector<HTMLButtonElement>('button[aria-label="Hold to dictate"]')!.focus());
    render({ voiceAvailable: true, voiceState: "recording", onVoiceStart: vi.fn(), onVoiceStop: vi.fn() });
    render({ value: "spoken text", voiceAvailable: true, onVoiceStart: vi.fn(), onVoiceStop: vi.fn() });
    expect(document.activeElement).toBe(textarea());
  });

  it("does not accept a hidden typeahead suggestion while dictation owns the draft", () => {
    const onAcceptSuggestion = vi.fn();
    const onKeyDown = vi.fn();
    render({ value: "draft", suggestion: " extra", voiceAvailable: true, voiceState: "recording", onVoiceStart: vi.fn(), onVoiceStop: vi.fn(), onAcceptSuggestion, onKeyDown });
    textarea().setSelectionRange(5, 5);
    act(() => textarea().dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true })));
    expect(onAcceptSuggestion).not.toHaveBeenCalled();
    expect(onKeyDown).not.toHaveBeenCalled();
  });

  it("finishes a keyboard hold even when focus moved before Space was released", () => {
    const onVoiceStop = vi.fn();
    render({ voiceAvailable: true, onVoiceStart: vi.fn(), onVoiceStop });
    const mic = container.querySelector<HTMLButtonElement>('button[aria-label="Hold to dictate"]')!;
    act(() => mic.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true })));
    render({ voiceAvailable: true, voiceState: "recording", onVoiceStart: vi.fn(), onVoiceStop });
    act(() => textarea().focus());
    act(() => textarea().dispatchEvent(new KeyboardEvent("keyup", { key: " ", bubbles: true, cancelable: true })));
    expect(onVoiceStop).toHaveBeenCalledTimes(1);
  });

  it("a cancelled keyboard hold cannot finish a later take", () => {
    const onVoiceStop = vi.fn();
    render({ voiceAvailable: true, onVoiceStart: vi.fn(), onVoiceStop });
    const mic = container.querySelector<HTMLButtonElement>('button[aria-label="Hold to dictate"]')!;
    act(() => mic.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true })));
    render({ voiceAvailable: true, voiceState: "recording", onVoiceStart: vi.fn(), onVoiceStop });
    render({ voiceAvailable: true, voiceState: "error", onVoiceStart: vi.fn(), onVoiceStop });
    render({ voiceAvailable: true, voiceState: "recording", onVoiceStart: vi.fn(), onVoiceStop });
    act(() => window.dispatchEvent(new KeyboardEvent("keyup", { key: " ", bubbles: true, cancelable: true })));
    expect(onVoiceStop).not.toHaveBeenCalled();
  });

  it("finishes a held take when the window loses focus, and never cancels it", () => {
    const onVoiceStop = vi.fn();
    const onVoiceCancel = vi.fn();
    render({ voiceAvailable: true, onVoiceStart: vi.fn(), onVoiceStop, onVoiceCancel });
    const mic = container.querySelector<HTMLButtonElement>('button[aria-label="Hold to dictate"]')!;
    act(() => mic.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true })));
    render({ voiceAvailable: true, voiceState: "recording", onVoiceStart: vi.fn(), onVoiceStop, onVoiceCancel });
    act(() => window.dispatchEvent(new Event("blur")));
    expect(onVoiceStop).toHaveBeenCalledTimes(1);
    expect(onVoiceCancel).not.toHaveBeenCalled();
  });

  it("leaves a take that is not being held alone when the window loses focus", () => {
    const onVoiceStop = vi.fn();
    render({ voiceAvailable: true, voiceState: "recording", onVoiceStart: vi.fn(), onVoiceStop });
    act(() => window.dispatchEvent(new Event("blur")));
    expect(onVoiceStop).not.toHaveBeenCalled();
  });

  it("finishes the take when the composer leaves the screen", () => {
    const onVoiceStop = vi.fn();
    render({ voiceAvailable: true, voiceState: "recording", onVoiceStart: vi.fn(), onVoiceStop });
    act(() => root.render(null));
    expect(onVoiceStop).toHaveBeenCalledTimes(1);
  });

  it("accepts assistive-technology activation as a toggle", () => {
    const onVoiceStart = vi.fn();
    const onVoiceStop = vi.fn();
    render({ voiceAvailable: true, onVoiceStart, onVoiceStop });
    act(() => container.querySelector<HTMLButtonElement>('button[aria-label="Hold to dictate"]')!.click());
    expect(onVoiceStart).toHaveBeenCalledTimes(1);
    render({ voiceAvailable: true, voiceState: "recording", onVoiceStart, onVoiceStop });
    act(() => container.querySelector<HTMLButtonElement>('button[aria-label="Stop dictating"]')!.click());
    expect(onVoiceStop).toHaveBeenCalledTimes(1);
  });

  it.each([100, 350])("handles a %i ms pointer press without cancelling on capture release", elapsed => {
    const onVoiceStart = vi.fn();
    const onVoiceStop = vi.fn();
    const onVoiceCancel = vi.fn();
    render({ voiceAvailable: true, onVoiceStart, onVoiceStop, onVoiceCancel });
    const mic = container.querySelector<HTMLButtonElement>('button[aria-label="Hold to dictate"]')!;
    mic.setPointerCapture = vi.fn();
    mic.hasPointerCapture = () => true;
    mic.releasePointerCapture = () => { mic.dispatchEvent(new Event("lostpointercapture", { bubbles: true })); };
    const now = vi.spyOn(Date, "now").mockReturnValue(0);
    act(() => mic.dispatchEvent(new MouseEvent("pointerdown", { button: 0, bubbles: true })));
    now.mockReturnValue(elapsed);
    act(() => mic.dispatchEvent(new MouseEvent("pointerup", { button: 0, bubbles: true })));
    now.mockRestore();
    expect(onVoiceStart).toHaveBeenCalledTimes(1);
    expect(onVoiceStop).toHaveBeenCalledTimes(elapsed >= 300 ? 1 : 0);
    expect(onVoiceCancel).not.toHaveBeenCalled();
  });

  describe("inline suggestions", () => {
    it("preserves backwards focus navigation with Shift+Tab", () => {
      const onAcceptSuggestion = vi.fn();
      render({ value: "draft", suggestion: " continues", onAcceptSuggestion });
      textarea().setSelectionRange(5, 5);
      const event = new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true });
      act(() => textarea().dispatchEvent(event));
      expect(onAcceptSuggestion).not.toHaveBeenCalled();
      expect(event.defaultPrevented).toBe(false);
    });

    const putCaretAtEnd = (value: string) => {
      act(() => {
        textarea().setSelectionRange(value.length, value.length);
        textarea().dispatchEvent(new Event("select", { bubbles: true }));
      });
    };

    it("renders ghost text after the draft when the caret is at the end", () => {
      render({ value: "let's ship the", suggestion: " release" });
      putCaretAtEnd("let's ship the");
      // A re-render is needed for the caret-at-end check to observe the
      // selection set above — mirrors how a real keyup/mouseup would.
      render({ value: "let's ship the", suggestion: " release" });

      expect(container.textContent).toContain("release");
    });

    it("hides the ghost text once the caret has moved away from the end", () => {
      render({ value: "let's ship the release", suggestion: " notes" });
      act(() => {
        textarea().setSelectionRange(0, 0);
        textarea().dispatchEvent(new Event("select", { bubbles: true }));
      });

      // "notes" must not appear as ghost text once the caret is no longer
      // trailing the draft — the continuation would land in the wrong place.
      expect(container.textContent).not.toContain("notes");
    });

    it("accepts the suggestion on Tab and prevents the browser's own Tab behavior", () => {
      const onAcceptSuggestion = vi.fn();
      render({ value: "draft", suggestion: " continues", onAcceptSuggestion });
      putCaretAtEnd("draft");
      render({ value: "draft", suggestion: " continues", onAcceptSuggestion });

      const event = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
      act(() => { textarea().dispatchEvent(event); });

      expect(onAcceptSuggestion).toHaveBeenCalledTimes(1);
      expect(event.defaultPrevented).toBe(true);
    });

    it("yields Tab to a mention/slash popover that already handled it", () => {
      const onAcceptSuggestion = vi.fn();
      // The composer's own onKeyDown mirrors what App.tsx does for an open
      // popover: it claims the key by calling preventDefault first.
      const onKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => event.preventDefault();
      render({ value: "@fi", suggestion: " le.ts", onAcceptSuggestion, onKeyDown });
      putCaretAtEnd("@fi");
      render({ value: "@fi", suggestion: " le.ts", onAcceptSuggestion, onKeyDown });

      act(() => {
        textarea().dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }));
      });

      expect(onAcceptSuggestion).not.toHaveBeenCalled();
    });

    it("does not accept Tab after the caret moves away, even before a re-render", () => {
      const onAcceptSuggestion = vi.fn();
      render({ value: "draft", suggestion: " continues", onAcceptSuggestion });
      putCaretAtEnd("draft");

      act(() => textarea().setSelectionRange(0, 0));
      const event = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
      act(() => { textarea().dispatchEvent(event); });

      expect(onAcceptSuggestion).not.toHaveBeenCalled();
      expect(event.defaultPrevented).toBe(false);
    });

    it("does nothing on Tab when there is no suggestion to accept", () => {
      const onAcceptSuggestion = vi.fn();
      render({ value: "draft", onAcceptSuggestion });

      const event = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
      act(() => { textarea().dispatchEvent(event); });

      expect(onAcceptSuggestion).not.toHaveBeenCalled();
      expect(event.defaultPrevented).toBe(false);
    });
  });

  describe("image attachments", () => {

    it("hands the paste to the owner before the textarea can insert anything", () => {
      const onPaste = vi.fn();
      render({ value: "draft", onPaste });

      // jsdom has no ClipboardEvent constructor; a plain paste event carries
      // everything the forwarding contract needs.
      const event = new Event("paste", { bubbles: true, cancelable: true });
      act(() => { textarea().dispatchEvent(event as unknown as ClipboardEvent); });

      expect(onPaste).toHaveBeenCalledTimes(1);
    });

    it("renders one removable chip per attachment, with its own id", () => {
      const onRemoveAttachment = vi.fn();
      render({
        value: "",
        attachments: [
          { id: "a", mediaType: "image/png", dataUri: "data:image/png;base64,AAA" },
          { id: "b", mediaType: "image/jpeg", dataUri: "data:image/jpeg;base64,BBB" },
        ],
        onRemoveAttachment,
      });

      expect(container.querySelectorAll("img")).toHaveLength(2);
      const removeButtons = container.querySelectorAll<HTMLButtonElement>('button[aria-label="Remove attached image"]');
      expect(removeButtons).toHaveLength(2);
      act(() => removeButtons[1].click());
      expect(onRemoveAttachment).toHaveBeenCalledWith("b");
    });

    it("lets Enter send when the message is only an image", () => {
      const onSubmit = vi.fn();
      render({ value: "", attachments: [{ id: "a", mediaType: "image/png", dataUri: "data:image/png;base64,AAA" }], onSubmit });

      const event = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
      act(() => { textarea().dispatchEvent(event); });

      expect(onSubmit).toHaveBeenCalledTimes(1);
    });

    it("keeps an image-only send blocked while the composer is locked", () => {
      const onSubmit = vi.fn();
      render({ value: "", disabled: true, attachments: [{ id: "a", mediaType: "image/png", dataUri: "data:image/png;base64,AAA" }], onSubmit });

      const event = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
      act(() => { textarea().dispatchEvent(event); });

      expect(onSubmit).not.toHaveBeenCalled();
    });

    it("opens an attached picture whole, with only a close button, and closes it", async () => {
      const onSubmit = vi.fn();
      const window = { appName: "Bridge", bundleId: "dev.bridge.deck", windowTitle: "Bridge", text: null };
      render({ value: "draft", onSubmit, attachments: [{ id: "shot", mediaType: "image/png", dataUri: "data:image/png;base64,BBB", window }] });
      const preview = () => document.querySelector('[data-slot="image-preview"]');
      expect(preview()).toBeNull();
      await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="Open Window of Bridge"]')!.click());
      expect(preview()!.querySelector("img")!.getAttribute("src")).toBe("data:image/png;base64,BBB");
      expect(preview()!.textContent).toBe("");
      await act(async () => preview()!.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!.click());
      await vi.waitFor(() => expect(preview()).toBeNull());
      expect(onSubmit).not.toHaveBeenCalled();
    });

    it("shows an appshot with its app and window, beside a pasted image, and removes it", () => {
      const onRemoveAttachment = vi.fn();
      const window = { appName: "Safari", bundleId: "com.apple.Safari", windowTitle: "PAY-19 · Linear", text: "Invoice" };
      render({
        value: "draft",
        appshotTarget: "chat:a",
        attachments: [
          { id: "pasted", mediaType: "image/png", dataUri: "data:image/png;base64,AAA" },
          { id: "shot", mediaType: "image/png", dataUri: "data:image/png;base64,BBB", window },
          { id: "text", mediaType: "text/plain", dataUri: "", window: { ...window, windowTitle: "" } },
          { id: "own", mediaType: "image/png", dataUri: "data:image/png;base64,CCC", window: { appName: "Bridge", bundleId: "dev.bridge.deck", windowTitle: "Bridge", text: null } },
        ],
        onRemoveAttachment,
      });

      const chips = container.querySelectorAll("[data-appshot]");
      expect(chips).toHaveLength(3);
      expect(chips[0].textContent).toContain("Safari");
      expect(chips[0].textContent).toContain("PAY-19 · Linear");
      expect(chips[0].querySelector("img")?.getAttribute("alt")).toBe("Window of Safari · PAY-19 · Linear");
      expect(chips[1].querySelector("img")).toBeNull();
      expect(chips[1].textContent).toContain("Window text");
      expect(chips[2].textContent).toBe("BridgeWindow");
      expect(container.querySelectorAll('button[aria-label="Remove attached image"]')).toHaveLength(1);
      act(() => container.querySelector<HTMLButtonElement>('button[aria-label="Remove Safari · PAY-19 · Linear"]')!.click());
      expect(onRemoveAttachment).toHaveBeenCalledWith("shot");
      expect(textarea().getAttribute("data-appshot-target")).toBe("chat:a");
    });
  });
});

describe("browser context attachments", () => {
  it("shows removable untrusted context while preserving the user's prompt", () => {
    const onRemoveBrowserSelection = vi.fn();
    const onChange = vi.fn();
    render({ value: "Make this blue", onChange, onRemoveBrowserSelection, browserSelections: [{
      id: "selected-1", sessionId: "task-1", tabId: "tab-1", navigationId: 2,
      url: "http://localhost:3000/", title: "Preview", selector: "button", snippet: "<button>Save</button>",
      bounds: { x: 0, y: 0, width: 100, height: 40 }, annotations: [],
    }] });
    expect(container.textContent).toContain("Page element");
    act(() => container.querySelector<HTMLButtonElement>('button[aria-label="Remove browser selection"]')!.click());
    expect(onRemoveBrowserSelection).toHaveBeenCalledWith("selected-1");
    expect(onChange).not.toHaveBeenCalled();
    expect(textarea().value).toBe("Make this blue");
  });
  it("keeps Stop and Steer on the textarea's row in the inline layout", () => {
    render({ layout: "inline", working: true, activeAction: "steer", onStop: () => {}, value: "go" });
    const row = textarea().closest("div.flex.items-end");
    expect(row).not.toBeNull();
    expect(row!.contains(stop())).toBe(true);
    expect(row!.contains(container.querySelector('button[type="submit"]'))).toBe(true);
    expect(textarea().className).toContain("text-sm");
  });

  it("keeps the dock layout's controls below the textarea", () => {
    render({ working: true, activeAction: "steer", onStop: () => {} });
    expect(textarea().closest("div.flex.items-end")).toBeNull();
    expect(textarea().className).toContain("text-message");
  });

  // A narrow window used to wrap attach, mic and Send onto a row of their own
  // under the model chip, with an empty run on the left. The model side gives
  // way instead: the chip truncates and the controls keep one row.
  it("keeps attach, mic and Send on the model chip's row in a narrow composer", () => {
    render({
      onAttachFiles: () => {},
      modelControl: <button type="button">Claude · Opus 5.5</button>,
      accessControl: <button type="button">Tools</button>,
    });
    const submit = container.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    const model = [...container.querySelectorAll("button")].find(button => button.textContent === "Claude · Opus 5.5")!;
    const sendCluster = submit.parentElement!;
    const row = sendCluster.parentElement!;
    const modelCluster = [...row.children].find(child => child.contains(model))!;
    expect(modelCluster).toBeDefined();
    // Only the model chip gives way; the chat's own controls keep their size.
    const tools = [...container.querySelectorAll("button")].find(button => button.textContent === "Tools")!;
    expect(tools.parentElement!.className.split(/\s+/)).toContain("shrink-0");
    expect(model.parentElement!.className.split(/\s+/)).toContain("min-w-0");
    expect(row.className.split(/\s+/)).not.toContain("flex-wrap");
    expect(sendCluster.className.split(/\s+/)).not.toContain("flex-wrap");
    expect(sendCluster.className.split(/\s+/)).toContain("shrink-0");
    expect(modelCluster.className.split(/\s+/)).toEqual(expect.arrayContaining(["min-w-0", "flex-1"]));
    expect(attach() && sendCluster.contains(attach())).toBe(true);
  });

  it("leaves the inline layout's controls at their own size beside the field", () => {
    render({ layout: "inline", modelControl: <button type="button">Claude · Opus 5.5</button> });
    const model = [...container.querySelectorAll("button")].find(button => button.textContent === "Claude · Opus 5.5")!;
    const cluster = model.parentElement!.parentElement!;
    expect(cluster.className.split(/\s+/)).not.toContain("flex-1");
  });

  it("measures itself, so its controls can answer to the composer's width", () => {
    render();
    expect(container.querySelector("form")!.className.split(/\s+/)).toContain("@container/composer");
  });

});

describe("ComposerPill text selection", () => {
  // A double click beside an empty composer must not paint the placeholder as
  // selected text. The mirror holds the placeholder (or the draft) as real DOM
  // text and the overlay holds the draft plus the typeahead suggestion; neither
  // may join a selection. The textarea keeps native selection.
  it("keeps the height mirror and suggestion overlay out of text selection", () => {
    render({ value: "", placeholder: "Message Bridge…" });
    const mirror = [...container.querySelectorAll<HTMLElement>('div[aria-hidden="true"]')].find(el => el.textContent?.startsWith("Message Bridge…"));
    expect(mirror, "the mirror carries the placeholder text").toBeDefined();
    expect(mirror!.classList.contains("select-none")).toBe(true);

    render({ value: "draft", suggestion: " extra", placeholder: "Message Bridge…", onAcceptSuggestion: vi.fn() });
    // The overlay follows the caret; a click is how the composer notices it.
    act(() => { textarea().setSelectionRange(5, 5); textarea().dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    const overlay = [...container.querySelectorAll<HTMLElement>('div[aria-hidden="true"]')].find(el => el.textContent === "draft extra");
    expect(overlay, "the suggestion overlay is drawn").toBeDefined();
    expect(overlay!.classList.contains("select-none")).toBe(true);

    expect(textarea().classList.contains("select-none")).toBe(false);
    expect(textarea().classList.contains("select-text")).toBe(true);
  });

  it("renders finalized and muted provisional dictation segments in an aria-hidden overlay and commits exact text on finish", () => {
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame", "performance"] });
    try {
      const onVoicePrewarm = vi.fn();
      render({
        value: "Hello world.",
        voiceAvailable: true,
        voiceState: "idle",
        onVoiceStart: vi.fn(),
        onVoiceStop: vi.fn(),
        onVoicePrewarm,
      });
      const mic = container.querySelector<HTMLButtonElement>('button[aria-label="Hold to dictate"]')!;
      act(() => { mic.focus(); });
      expect(onVoicePrewarm).toHaveBeenCalledTimes(1);

      render({
        value: "Hello world.",
        voiceAvailable: true,
        voiceState: "recording",
        voicePreview: "cruel brave",
        voiceDraftPreview: "Hello cruel brave world.",
        voiceSegments: {
          before: "Hello",
          lead: " ",
          finalized: "cruel",
          separator: " ",
          provisional: "brave",
          trail: " ",
          after: "world.",
        },
        onVoiceStart: vi.fn(),
        onVoiceStop: vi.fn(),
      });
      // Immediately on arrival, mirror and textarea hold the full target so height never jumps.
      expect(textarea().value).toBe("Hello cruel brave world.");
      const mirror = [...container.querySelectorAll<HTMLElement>('div[aria-hidden="true"]')].find(
        el => !el.hasAttribute("data-voice-overlay") && el.textContent?.includes("Hello cruel brave world."),
      );
      expect(mirror, "the height mirror measures the full target text").toBeDefined();

      // Advance through the reveal window so finalized + muted provisional text finishes draining.
      for (let elapsed = 0; elapsed <= 160; elapsed += 16) {
        act(() => { vi.advanceTimersByTime(16); });
      }
      const overlay = container.querySelector<HTMLElement>("[data-voice-overlay]")!;
      expect(overlay).not.toBeNull();
      expect(overlay.getAttribute("aria-hidden")).toBe("true");
      expect(overlay.querySelector("[data-voice-finalized]")?.textContent).toBe("cruel");
      const provisional = overlay.querySelector<HTMLElement>("[data-voice-provisional]")!;
      expect(provisional.textContent).toBe(" brave");
      expect(provisional.className).toContain("text-muted-foreground");

      render({
        value: "Hello cruel brave world.",
        voiceAvailable: true,
        voiceState: "idle",
        onVoiceStart: vi.fn(),
        onVoiceStop: vi.fn(),
      });
      expect(container.querySelector("[data-voice-overlay]")).toBeNull();
      expect(textarea().value).toBe("Hello cruel brave world.");
    } finally {
      vi.useRealTimers();
    }
  });

  it("applies caretRequest once on text commit, notifies owner to clear it, and does not replay on remount", () => {
    const onCaretRequestApplied = vi.fn();
    render({ value: "/" });
    textarea().blur();
    expect(document.activeElement).not.toBe(textarea());

    render({
      value: "/compact ",
      caretRequest: { text: "/compact ", caret: 9, nonce: 1 },
      onCaretRequestApplied,
    });
    expect(document.activeElement).toBe(textarea());
    expect(textarea().selectionStart).toBe(9);
    expect(textarea().selectionEnd).toBe(9);
    expect(onCaretRequestApplied).toHaveBeenCalledTimes(1);

    // Owner clears caretRequest in response to onCaretRequestApplied; remounting
    // the pill later must not steal focus or replay the old command.
    act(() => root.unmount());
    root = createRoot(container);
    render({ value: "/compact ", caretRequest: undefined, onCaretRequestApplied });
    expect(document.activeElement).not.toBe(textarea());
    expect(onCaretRequestApplied).toHaveBeenCalledTimes(1);
  });
});
