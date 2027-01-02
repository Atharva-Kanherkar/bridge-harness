// @vitest-environment jsdom
import { act, useEffect, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ComposerPill } from "./components/ComposerPill";
import { setHoldSpaceToDictate } from "./shortcutSettings";
import type { VoiceState } from "./voiceDictation";
import { HOLD_TO_DICTATE_MS } from "./useHoldToDictate";

let container: HTMLDivElement;
let root: Root;
const owned = { text: "" };
const voiceControl: { set?: (state: VoiceState) => void } = {};
const setVoice = (state: VoiceState) => voiceControl.set?.(state);
const onStart = vi.fn();
const onStop = vi.fn();

function Host({ initial, available }: { initial: string; available: boolean }) {
  const [value, setValue] = useState(initial);
  const [voice, set] = useState<VoiceState>("idle");
  useEffect(() => { voiceControl.set = set; }, []);
  return <ComposerPill value={value} onChange={text => { onText(text); setValue(text); }} onSubmit={() => {}}
    voiceAvailable={available} voiceState={voice}
    onVoiceStart={() => { onStart(owned.text, box().selectionStart, box().selectionEnd); set("recording"); }}
    onVoiceStop={() => { onStop(); set("idle"); }} onVoiceCancel={() => set("idle")} />;
}

const onText = (text: string) => { owned.text = text; };
const box = () => container.querySelector("textarea")!;
const mount = (initial = "", available = true) => {
  owned.text = initial;
  act(() => root.render(<Host initial={initial} available={available} />));
  box().focus();
};
const key = (type: "keydown" | "keyup", name = " ", target: EventTarget = box(), init: KeyboardEventInit = {}) => {
  const event = new KeyboardEvent(type, { key: name, bubbles: true, cancelable: true, ...init });
  act(() => { target.dispatchEvent(event); });
  return event;
};
/** What the browser does with a Space nobody claimed. */
const pressSpace = () => {
  const { selectionStart: start, selectionEnd: end, value } = box();
  if (key("keydown").defaultPrevented) return;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box(), `${value.slice(0, start)} ${value.slice(end)}`);
    box().setSelectionRange(start + 1, start + 1);
    box().dispatchEvent(new Event("input", { bubbles: true }));
  });
};
const wait = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  onStart.mockClear();
  onStop.mockClear();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  setHoldSpaceToDictate(true);
  vi.useRealTimers();
});

describe("holding Space", () => {
  it("dictates after half a second, without the space it typed, until it is let go", () => {
    mount("hello");
    box().setSelectionRange(5, 5);
    pressSpace();
    expect(box().value).toBe("hello ");
    wait(HOLD_TO_DICTATE_MS - 1);
    expect(onStart).not.toHaveBeenCalled();
    wait(1);
    expect(onStart.mock.calls).toEqual([["hello", 5, 5]]);
    expect(onStop).not.toHaveBeenCalled();
    key("keyup");
    expect(onStop).toHaveBeenCalledTimes(1);
    expect(box().value).toBe("hello");
  });

  it("gives back the selection the space replaced, for the spoken words to replace", () => {
    mount("one two three");
    box().setSelectionRange(4, 7);
    pressSpace();
    expect(box().value).toBe("one   three");
    wait(HOLD_TO_DICTATE_MS);
    expect(onStart).toHaveBeenCalledWith("one two three", 4, 7);
  });

  it("leaves a tap as one typed space", () => {
    mount("hello");
    box().setSelectionRange(5, 5);
    pressSpace();
    wait(200);
    key("keyup");
    wait(HOLD_TO_DICTATE_MS);
    expect(onStart).not.toHaveBeenCalled();
    expect(box().value).toBe("hello ");
  });

  it("is off once another key is pressed during the hold", () => {
    mount();
    pressSpace();
    key("keydown", "a");
    wait(HOLD_TO_DICTATE_MS);
    expect(onStart).not.toHaveBeenCalled();
  });

  it("swallows the repeats, also after the take ended by itself", () => {
    mount();
    pressSpace();
    expect(key("keydown", " ", box(), { repeat: true }).defaultPrevented).toBe(true);
    wait(HOLD_TO_DICTATE_MS);
    act(() => setVoice("idle"));
    expect(key("keydown", " ", box(), { repeat: true }).defaultPrevented).toBe(true);
    key("keyup");
    expect(key("keydown").defaultPrevented).toBe(false);
  });

  it("finishes when the window loses the keyboard", () => {
    mount();
    pressSpace();
    wait(HOLD_TO_DICTATE_MS);
    act(() => { window.dispatchEvent(new Event("blur")); });
    expect(onStop).toHaveBeenCalledTimes(1);
  });

  it("works with nothing focused, but not in another field, on a button or under a dialog", () => {
    mount();
    const input = document.createElement("input");
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    const other = document.createElement("button");
    container.append(input, other);
    for (const target of [input, other]) {
      key("keydown", " ", target);
      wait(HOLD_TO_DICTATE_MS);
      key("keyup", " ", target);
    }
    container.append(dialog);
    key("keydown", " ", document.body);
    wait(HOLD_TO_DICTATE_MS);
    key("keyup", " ", document.body);
    expect(onStart).not.toHaveBeenCalled();
    dialog.remove();
    key("keydown", " ", document.body);
    wait(HOLD_TO_DICTATE_MS);
    expect(onStart).toHaveBeenCalledTimes(1);
  });

  it("repeats spaces as usual when it is switched off or dictation is unavailable", () => {
    mount();
    act(() => setHoldSpaceToDictate(false));
    expect(container.querySelector<HTMLElement>('[aria-label="Hold to dictate"]')!.dataset.tip).not.toContain("Space");
    pressSpace();
    expect(key("keydown", " ", box(), { repeat: true }).defaultPrevented).toBe(false);
    wait(HOLD_TO_DICTATE_MS);
    act(() => setHoldSpaceToDictate(true));
    expect(container.querySelector<HTMLElement>('[aria-label="Hold to dictate"]')!.dataset.tip).toContain("hold Space");
    act(() => root.render(<Host initial="" available={false} />));
    key("keydown");
    wait(HOLD_TO_DICTATE_MS);
    expect(onStart).not.toHaveBeenCalled();
  });
});
