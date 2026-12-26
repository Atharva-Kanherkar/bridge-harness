// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bridgeApi } from "../api";
import type { ConversationItem } from "../conversation";
import { FrameActionsContext } from "../mcp-apps/frameActions";
import type { ThemeDraft, ThemeFile } from "../protocol/generated/protocol";
import { applyTheme } from "../theme";
import { drawDraft } from "../themes/chatDraft";
import { themeEditor } from "../themes/editor";
import { colorsOnPage } from "../themes/measure";
import { paintedFor } from "../themes/active";
import { themes } from "../themes/store";
import { trials } from "../themes/trying";
import { ThemeDraftCall } from "./ThemeDraftCall";
import { TrialBar } from "./themes/TrialBar";

// The card on the mock core. Each test drafts under hashes of its own, since a
// card that was drawn once is kept.
let container: HTMLDivElement;
let root: Root;
let stop: () => void;
let made = 0;
const drafts = new Map<string, ThemeDraft>();
/** A moment, and as long as a card needs to load. */
const settle = async () => {
  for (let tries = 0; tries < 400; tries += 1) {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)); });
    if (!container.querySelector('[aria-label="Loading the theme"]')) return;
  }
};
const cafe = { appearance: "dark", background: "#2a1f1a", accent: "#d9a066" } as const;
const night: ThemeFile = { version: 1, id: "night", name: "Night", appearance: "dark", colors: { canvas: "#101418" } };
function drafted(more: Partial<ThemeDraft> = {}): ThemeDraft {
  made += 1;
  const draft: ThemeDraft = { draftId: `draft-${made}`, contentHash: `sha256:${String(made).padStart(64, "0")}`, name: "Cafe", steps: [cafe], ...more };
  drafts.set(draft.contentHash, draft);
  return draft;
}
const call = ({ draftId, contentHash }: ThemeDraft, more: Partial<ConversationItem> = {}): ConversationItem =>
  ({ key: contentHash, type: "activity", eventId: 1, sequence: 1, turn: 1, text: "", status: "completed", data: { name: "mcp__bridge__themes_draft", aggregatedOutput: JSON.stringify({ draftId, contentHash }) }, ...more });
const ask = vi.fn();
async function show(items: ConversationItem[], props: { readOnly?: boolean; sessionId?: string } = { sessionId: "chat-1" }) {
  await act(async () => root.render(<FrameActionsContext.Provider value={{ ask }}>{items.map(item => <ThemeDraftCall key={item.key} item={item} {...props} />)}<TrialBar /></FrameActionsContext.Provider>));
  await settle();
}
const cards = () => [...container.querySelectorAll<HTMLElement>("[data-theme-draft]")];
const button = (text: string, at = 0) => [...(cards()[at] ?? container).querySelectorAll("button")].find(node => node.textContent === text);
const click = async (text: string, at = 0) => { expect(button(text, at), text).toBeTruthy(); await act(async () => button(text, at)!.click()); await settle(); };
const saved = () => themes.state().library!.themes;

/** The card draws a picture only when this Bridge has it. */
const drawnScene = { id: "scene:ridge", dim: 0, blur: 0, solid: 86, x: 50, y: 50 };

beforeEach(async () => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("matchMedia", (media: string) => ({ matches: true, media, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
  ask.mockClear();
  await themes.refresh();
  for (const { id } of themes.state().library!.themes) await themes.remove(id);
  await themes.useDefault();
  applyTheme("system");
  vi.spyOn(bridgeApi, "getThemeDraft").mockImplementation(async ({ contentHash }) => {
    const draft = drafts.get(contentHash);
    if (!draft) throw new Error("This draft is no longer kept. Ask for it again.");
    return draft;
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  stop = themes.start();
});

afterEach(async () => {
  await act(async () => { trials.stop(); themeEditor.discard(); });
  stop();
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("a theme a chat proposes", () => {
  it("shows the scene the chat drew, and wears it with the theme", async () => {
    await show([call(drafted({ picture: drawnScene }))]);
    await settle();
    expect(container.querySelector("[data-theme-draft] img")?.getAttribute("src")).toBeTruthy();
    await click("Try it on");
    expect(trials.state()?.theme.picture).toEqual(drawnScene);
    expect(saved()).toEqual([]);
    await click("Save");
    expect(saved()[0].picture).toEqual(drawnScene);
  });

  it("E5: leaves no style sheet, listener or timer behind after repeated drafts, tries and closes", { timeout: 60_000 }, async () => {
    const listeners = new Map<string, number>();
    const targets: [string, EventTarget][] = [["window", window], ["document", document], ["html", document.documentElement], ["body", document.body]];
    for (const [name, target] of targets) {
      // One entry per type, function and phase, as the browser keeps them.
      const kept = new Map<unknown, Set<string>>();
      const key = (type: string, options: unknown) => `${name} ${type} ${typeof options === "object" && options ? !!(options as AddEventListenerOptions).capture : !!options}`;
      const [add, remove] = [target.addEventListener, target.removeEventListener];
      vi.spyOn(target, "addEventListener").mockImplementation(function (this: EventTarget, type: string, listener: EventListenerOrEventListenerObject | null, options?: unknown) {
        const at = key(type, options);
        const known = kept.get(listener) ?? new Set<string>();
        if (!known.has(at)) listeners.set(at, (listeners.get(at) ?? 0) + 1);
        kept.set(listener, known.add(at));
        add.call(target, type, listener, options as AddEventListenerOptions);
      });
      vi.spyOn(target, "removeEventListener").mockImplementation(function (this: EventTarget, type: string, listener: EventListenerOrEventListenerObject | null, options?: unknown) {
        const at = key(type, options);
        if (kept.get(listener)?.delete(at)) listeners.set(at, listeners.get(at)! - 1);
        remove.call(target, type, listener, options as EventListenerOptions);
      });
    }
    const intervals = new Set<unknown>();
    const [start, end] = [globalThis.setInterval, globalThis.clearInterval];
    vi.stubGlobal("setInterval", (...args: Parameters<typeof setInterval>) => { const id = start(...args); intervals.add(id); return id; });
    vi.stubGlobal("clearInterval", (id: Parameters<typeof clearInterval>[0]) => { intervals.delete(id); end(id); });
    const count = () => ({
      styles: document.querySelectorAll("style, link[rel=stylesheet]").length,
      listeners: Object.fromEntries([...listeners].filter(([, number]) => number)),
      intervals: intervals.size,
      rules: document.getElementById("bridge-palette")?.textContent ?? null,
      colors: colorsOnPage(),
      onPage: container.childElementCount,
    });
    const once = async () => {
      await show([call(drafted())]);
      await click("Try it on");
      expect(colorsOnPage()).not.toBeNull();
      await click("Put back");
      await show([]);
    };
    await once();
    const before = count();
    for (let run = 0; run < 10; run += 1) await once();
    expect(count()).toEqual(before);
    // The count does see one that stays.
    window.addEventListener("resize", ask);
    expect(count()).not.toEqual(before);
    window.removeEventListener("resize", ask);
  });

  it("changes nothing until a person clicks", async () => {
    await show([call(drafted())]);
    expect(cards()[0].textContent).toContain("Nothing has changed yet.");
    expect([colorsOnPage(), saved(), trials.state()]).toEqual([paintedFor(null, {})!.values, [], null]);
  });

  it("is tried and put back, from the card or from the bar", async () => {
    await show([call(drafted())]);
    await click("Try it on");
    expect(cards()[0].dataset.themeDraft).toBe("trying");
    expect(colorsOnPage()).toMatchObject({ "--dark-background": "#2a1f1a" });
    await click("Put back");
    expect(colorsOnPage()).toEqual(paintedFor(null, {})!.values);
    await click("Try it on");
    const bar = [...container.querySelectorAll("button")].filter(node => node.textContent === "Put back").at(-1)!;
    expect(bar.closest("[data-theme-draft]")).toBeNull();
    await act(async () => bar.click());
    expect([colorsOnPage(), cards()[0].dataset.themeDraft, saved()]).toEqual([paintedFor(null, {})!.values, "draft", []]);
  });

  it("tries one card at a time", async () => {
    await show([call(drafted()), call(drafted({ steps: [cafe, { appearance: "dark", background: "darker" }] }))]);
    await click("Try it on", 0);
    await click("Try it on", 1);
    expect(cards().map(card => card.dataset.themeDraft)).toEqual(["draft", "trying"]);
  });

  it("is saved and worn with Save, and says so", async () => {
    await show([call(drafted())]);
    await click("Try it on");
    await click("Save");
    expect(saved().map(theme => [theme.id, theme.name])).toEqual([["cafe", "Cafe"]]);
    expect(themes.state().choice.dark).toBe("cafe");
    expect(trials.state()).toBeNull();
    expect(colorsOnPage()).toMatchObject({ "--dark-background": "#2a1f1a" });
    expect(cards()[0].textContent).toContain("Saved, and on in dark mode");
    expect(button("Try it on")).toBeUndefined();
  });

  it("does not take the place of a newer choice by itself, and can be used again", async () => {
    await show([call(drafted())]);
    await click("Save");
    await act(async () => themes.pick("dark", "ocean"));
    await settle();
    expect(cards()[0].dataset.themeDraft).toBe("saved");
    expect(themes.state().choice.dark).toBe("ocean");
    await click("Use it");
    expect(themes.state().choice.dark).toBe("cafe");
  });

  it("replaces a version from this chat at once", async () => {
    await show([call(drafted()), call(drafted({ steps: [cafe, { appearance: "dark", background: "darker" }] }))]);
    await click("Save", 0);
    await click("Replace Cafe", 1);
    expect(saved()).toHaveLength(1);
    expect(cards().map(card => card.dataset.themeDraft)).toEqual(["draft", "worn"]);
  });

  it("asks before it replaces a version that was not seen here, and again when that one changes", async () => {
    const other = drawDraft(drafted({ steps: [{ ...cafe, background: "#101820" }] })).theme;
    await themes.save(other, null);
    await show([call(drafted())]);
    await click("Replace Cafe");
    expect(cards()[0].textContent).toContain("You already have another version of Cafe. Save again to replace it.");
    expect(saved()).toEqual([other]);
    const newer = drawDraft(drafted({ steps: [{ ...cafe, background: "#203040" }] })).theme;
    await act(async () => themes.save(newer, other));
    await click("Replace Cafe");
    expect(saved()).toEqual([newer]);
    await click("Replace Cafe");
    expect(saved()[0]).toEqual(drawDraft([...drafts.values()].find(draft => draft.contentHash === `sha256:${String(made - 1).padStart(64, "0")}`)!).theme);
  });

  it("asks again when the core has another version by the time of the click", async () => {
    await themes.save(night, null);
    await show([call(drafted({ name: "Night", base: night, steps: [{ appearance: "dark", accent: "#ff8800" }] }))]);
    const newer = { ...night, colors: { canvas: "#000000" } };
    vi.spyOn(bridgeApi, "saveTheme").mockImplementationOnce(async () => {
      vi.mocked(bridgeApi.saveTheme).mockRestore();
      const { state } = await bridgeApi.listThemes();
      await bridgeApi.saveTheme({ expectedRevision: state.revision, theme: newer, replace: true });
      return { outcome: "stale", state };
    });
    await click("Replace Night");
    await settle();
    expect(cards()[0].textContent).toContain("Save again to replace that version.");
    expect(saved()).toEqual([newer]);
    await click("Replace Night");
    expect(saved()[0].colors.accent).toBe("#ff8800");
  });

  it("says why it could not be saved", async () => {
    await show([call(drafted())]);
    vi.spyOn(bridgeApi, "saveTheme").mockRejectedValueOnce(new Error("Bridge keeps up to 100 themes. Remove one to save another."));
    await click("Save");
    expect(cards()[0].querySelector('[role="alert"]')!.textContent).toContain("up to 100 themes");
    expect(cards()[0].dataset.themeDraft).toBe("draft");
  });

  it("fills the composer to change it, with the draft's id", async () => {
    const draft = drafted();
    await show([call(draft)]);
    await click("Revise");
    expect(ask).toHaveBeenCalledWith(`Change the theme draft “Cafe” (${draft.draftId}): `);
  });

  it("cannot be tried while a theme is being made, or under Omarchy", async () => {
    await show([call(drafted())]);
    await act(async () => themeEditor.create(null, "dark"));
    expect(button("Try it on")!.disabled).toBe(true);
    await act(async () => themeEditor.discard());
    expect(button("Try it on")!.disabled).toBe(false);
    await act(async () => { document.documentElement.dataset.skin = "omarchy"; });
    await settle();
    expect(button("Try it on")!.disabled).toBe(true);
    expect(cards()[0].textContent).toContain("Omarchy");
    await act(async () => { delete document.documentElement.dataset.skin; });
  });

  it("has no buttons in history, and no card without its chat", async () => {
    await show([call(drafted())], { sessionId: "chat-1", readOnly: true });
    expect(cards()).toHaveLength(1);
    expect(cards()[0].querySelector("button")).toBeNull();
    await show([call(drafted())], {});
    expect(cards()).toHaveLength(0);
    expect(container.textContent).toContain("Open the original chat");
  });

  it("waits, says when nothing was drafted, and offers another try when the draft cannot be read", async () => {
    const draft = drafted();
    await show([call(draft, { status: "inProgress", data: { name: "mcp__bridge__themes_draft" } })]);
    expect(container.querySelector('[aria-label="Drafting a theme"]')).not.toBeNull();
    await show([call(draft, { status: "failed" })]);
    expect(container.textContent).toContain("Theme not drafted.");
    drafts.delete(draft.contentHash);
    await show([call(draft)]);
    expect(container.querySelector('[role="alert"]')!.textContent).toContain("no longer kept");
    await click("Ask for it again");
    expect(ask).toHaveBeenCalledWith(expect.stringContaining("themes_draft"));
    drafts.set(draft.contentHash, draft);
    await click("Try again");
    expect(cards()).toHaveLength(1);
  });

  it("shows at once when it scrolls back into view", async () => {
    const draft = drafted();
    await show([call(draft)]);
    await show([]);
    await act(async () => root.render(<ThemeDraftCall item={call(draft)} sessionId="chat-1" />));
    expect(cards()).toHaveLength(1);
    expect(vi.mocked(bridgeApi.getThemeDraft)).toHaveBeenCalledTimes(1);
  });
});
