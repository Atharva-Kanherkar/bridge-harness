// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ESCAPE_STOP_STORAGE_KEY, readEscapeStop } from "../../escapeStopSettings";
import { chordLabel, matchShortcut, SHORTCUTS, type KeyStroke } from "../../keymap";
import { CHORDS_STORAGE_KEY, HOLD_SPACE_STORAGE_KEY, isRecordingChord, menuAccelerators, parseCustomChords, resetAllChords, setHoldSpaceToDictate } from "../../shortcutSettings";
import { ShortcutsPage } from "./ShortcutsPage";

let container: HTMLDivElement;
let root: Root;
let store: Map<string, string>;

const stroke = (overrides: Partial<KeyStroke>): KeyStroke => ({ key: "", code: "", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...overrides });
const button = (label: string) => container.querySelector<HTMLButtonElement>(`button[aria-label^="${label}"]`)!;
const click = (target: HTMLElement) => act(() => target.click());
const press = (overrides: Partial<KeyStroke>) => act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { ...stroke(overrides), bubbles: true, cancelable: true })); });
const alertText = () => container.querySelector('[role="alert"]')?.textContent;

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  store = new Map();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, value); },
    removeItem: (key: string) => { store.delete(key); },
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  act(() => root.render(<ShortcutsPage />));
});

afterEach(() => {
  act(() => { resetAllChords(); setHoldSpaceToDictate(true); });
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe("the shortcuts page", () => {
  it("lists every command", () => {
    for (const shortcut of SHORTCUTS) expect(container.textContent).toContain(shortcut.label);
  });

  it("holds Space to dictate unless switched off, and keeps the choice", () => {
    const toggle = button("Hold Space to dictate");
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    click(toggle);
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(store.get(HOLD_SPACE_STORAGE_KEY)).toBe("off");
  });

  it("asks for two presses of Esc until the person chooses otherwise, and keeps the choice", () => {
    expect(readEscapeStop()).toBe("confirm");
    click([...container.querySelectorAll("button")].find(item => item.textContent === "Press once")!);
    expect(store.get(ESCAPE_STOP_STORAGE_KEY)).toBe("stop");
    store.set(ESCAPE_STOP_STORAGE_KEY, "nonsense");
    expect(readEscapeStop()).toBe("confirm");
  });

  it("moves a command to the pressed keys everywhere, and back", () => {
    click(button("Change New chat"));
    expect(isRecordingChord()).toBe(true);
    press({ key: "Meta", metaKey: true });
    press({ key: "j", code: "KeyJ", metaKey: true });
    expect(isRecordingChord()).toBe(false);
    expect(chordLabel("new-chat")).toBe("⌘J");
    expect(menuAccelerators()["new-chat"]).toBe("CmdOrCtrl+J");
    expect(matchShortcut(stroke({ key: "j", metaKey: true }))?.shortcut.id).toBe("new-chat");
    expect(matchShortcut(stroke({ key: "n", metaKey: true }))).toBeUndefined();
    expect(parseCustomChords(store.get(CHORDS_STORAGE_KEY)!)).toEqual({ "new-chat": { key: "j", meta: true } });
    click(button("Reset New chat"));
    expect(chordLabel("new-chat")).toBe("⌘N");
    expect(store.has(CHORDS_STORAGE_KEY)).toBe(false);
  });

  it("reads the physical key behind Option and Shift", () => {
    click(button("Change Notes"));
    press({ key: "∆", code: "KeyJ", metaKey: true, altKey: true });
    expect(chordLabel("open-notes")).toBe("⌥⌘J");
    expect(matchShortcut(stroke({ key: "∆", code: "KeyJ", metaKey: true, altKey: true }))?.shortcut.id).toBe("open-notes");
    click(button("Change Notes"));
    press({ key: "{", code: "BracketLeft", metaKey: true, shiftKey: true });
    expect(menuAccelerators()["open-notes"]).toBe("Shift+CmdOrCtrl+[");
    expect(matchShortcut(stroke({ key: "{", code: "BracketLeft", metaKey: true, shiftKey: true }))?.shortcut.id).toBe("open-notes");
  });

  it("refuses a taken, reserved or bare key and keeps listening", () => {
    click(button("Change New chat"));
    press({ key: "k", code: "KeyK", metaKey: true });
    expect(alertText()).toBe("Already used by Apps.");
    press({ key: "3", code: "Digit3", metaKey: true });
    expect(alertText()).toBe("Already used by Jump to chat 1-9.");
    press({ key: "+", code: "Equal", metaKey: true, shiftKey: true });
    expect(alertText()).toBe("Already used by Zoom in.");
    press({ key: "c", code: "KeyC", metaKey: true });
    expect(alertText()).toContain("system or text editing");
    press({ key: "j", code: "KeyJ" });
    expect(alertText()).toContain("Include ⌘");
    expect(chordLabel("new-chat")).toBe("⌘N");
    press({ key: "Escape", code: "Escape" });
    expect(alertText()).toBeUndefined();
    expect(isRecordingChord()).toBe(false);
  });

  it("does not reset onto a chord another command was given since", () => {
    click(button("Change New chat"));
    press({ key: "j", code: "KeyJ", metaKey: true });
    click(button("Change Settings"));
    press({ key: "n", code: "KeyN", metaKey: true });
    click(button("Reset New chat"));
    expect(alertText()).toBe("Already used by Settings.");
    expect(chordLabel("new-chat")).toBe("⌘J");
    click([...container.querySelectorAll("button")].find(item => item.textContent === "Reset all")!);
    expect(chordLabel("new-chat")).toBe("⌘N");
    expect(chordLabel("open-settings")).toBe("⌘,");
  });
});

describe("stored chords", () => {
  it("drops anything that is not a chord a person could have recorded", () => {
    expect(parseCustomChords("not json")).toEqual({});
    expect(parseCustomChords("null")).toEqual({});
    expect(parseCustomChords(JSON.stringify({
      "new-chat": { key: "j" }, "open-notes": { key: "F13", meta: true }, "jump-to-chat": { key: "j", meta: true }, nothing: { key: "j", meta: true }, "open-recall": "j",
    }))).toEqual({});
  });
});
