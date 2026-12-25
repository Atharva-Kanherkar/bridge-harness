// @vitest-environment jsdom
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ThemeAppearance, ThemeFile } from "../protocol/generated/protocol";
import { applyTheme } from "../theme";
import { BUILT_IN_THEMES, createThemes, paint, paintedFor, type ThemesApi } from "./active";
import { drawDraft } from "./chatDraft";
import { createThemeEditor } from "./editor";
import { colorsOnPage, random } from "./measure";
import { createMockThemes } from "./mockThemes";
import { createTrials, type Trial } from "./trying";

const page = document.documentElement;
const night: ThemeFile = { version: 1, id: "night", name: "Night", appearance: "dark", colors: { canvas: "#101418", accent: "#d08040" } };
const next = random(1688);
const hex = () => `#${Math.floor(next() * 2 ** 24).toString(16).padStart(6, "0")}`;
let made = 0;
const trialOf = (chat = "chat-1", half: ThemeAppearance = "dark", background = hex()): Trial => {
  made += 1;
  return { card: `card-${made}`, chat, half, theme: drawDraft({ draftId: "d", contentHash: "", name: "Cafe", steps: [{ appearance: half, background, accent: "#d9a066" }] }).theme };
};

function open(core = createMockThemes()) {
  const api: ThemesApi = {
    listThemes: async () => core.list(),
    selectThemes: async params => core.select(params),
    saveTheme: async params => core.save(params),
    removeTheme: async params => core.remove(params),
    saveThemePack: async params => core.savePack(params),
    onThemesChanged: async handler => core.onChanged(handler),
  };
  const themes = createThemes(api);
  const editor = createThemeEditor(themes);
  return { core, themes, editor, trials: createTrials(themes, editor) };
}
/** The screen shows what the core has now, in the mode the person chose. */
function expectStored({ core, themes }: ReturnType<typeof open>, dark = true) {
  const { light, dark: atNight } = core.list().state;
  const painted = paintedFor(themes.state().library, { light, dark: atNight });
  expect([colorsOnPage(), page.dataset.palette ?? null, page.classList.contains("dark")]).toEqual([painted?.values ?? null, painted?.key ?? null, dark]);
}

// The last colors settle a moment after the last test, and need the page then.
afterAll(() => vi.waitFor(() => expect(page.dataset.still).toBeUndefined()));

beforeEach(() => {
  vi.stubGlobal("matchMedia", (media: string) => ({ matches: true, media, addEventListener() {}, removeEventListener() {} }));
  localStorage.clear();
  paint(null);
  applyTheme("system");
});

describe("trying a theme from a chat", () => {
  it("is worn until the person stops, and nothing is written", async () => {
    const window = open();
    await window.themes.refresh();
    await window.themes.pick("dark", "ocean");
    const stored = JSON.stringify(window.core.list());
    const heard = vi.fn();
    const stop = window.trials.subscribe(heard);
    const trial = trialOf();
    expect(window.trials.start(trial)).toBe(true);
    expect(window.trials.state()).toBe(trial);
    expect(colorsOnPage()).toMatchObject({ "--dark-background": trial.theme.colors.canvas });
    window.trials.stop();
    expect(window.trials.state()).toBeNull();
    expectStored(window);
    expect(JSON.stringify(window.core.list())).toBe(stored);
    window.trials.stop();
    expect(heard).toHaveBeenCalledTimes(2);
    stop();
    window.trials.start(trialOf());
    expect(heard).toHaveBeenCalledTimes(2);
    window.trials.stop();
  });

  it("shows a light theme in light, and gives the mode back", async () => {
    const window = open();
    await window.themes.refresh();
    window.trials.start(trialOf("chat-1", "light", "#faf3ea"));
    expect(page.classList.contains("dark")).toBe(false);
    window.trials.stop();
    expectStored(window);
  });

  it("ends with its own chat, and not with another", async () => {
    const window = open();
    await window.themes.refresh();
    window.trials.start(trialOf("chat-1"));
    window.trials.leave("chat-2");
    expect(window.trials.state()).not.toBeNull();
    window.trials.leave("chat-1");
    expect(window.trials.state()).toBeNull();
    expectStored(window);
  });

  it("ends when a theme is picked, here or in another window", async () => {
    const window = open();
    await window.themes.refresh();
    window.trials.start(trialOf());
    const picked = window.themes.pick("dark", "ember");
    expect(window.trials.state()).toBeNull();
    await picked;
    expectStored(window);
    window.trials.start(trialOf());
    window.core.select({ expectedRevision: window.core.list().state.revision, dark: "iris" });
    await window.themes.refresh();
    expect(window.trials.state()).toBeNull();
    expectStored(window);
  });

  it("ends when the theme that is chosen already is picked again", async () => {
    const window = open();
    await window.themes.refresh();
    window.trials.start(trialOf());
    await window.themes.pick("dark", null);
    expect(window.trials.state()).toBeNull();
    expectStored(window);
  });

  it("goes on while themes are saved that are not chosen", async () => {
    const window = open();
    await window.themes.refresh();
    window.trials.start(trialOf());
    await window.themes.save(night, null);
    expect(window.trials.state()).not.toBeNull();
    window.trials.stop();
  });

  it("gives way to the theme editor, and waits for it to close", async () => {
    const window = open();
    await window.themes.refresh();
    const trial = trialOf();
    window.trials.start(trial);
    window.editor.create(BUILT_IN_THEMES[1], "dark");
    expect(window.trials.state()).toBeNull();
    const editing = colorsOnPage();
    expect(Object.values(editing!)).not.toContain(trial.theme.colors.canvas);
    expect(window.trials.start(trialOf())).toBe(false);
    expect(colorsOnPage()).toEqual(editing);
    window.editor.discard();
    expectStored(window);
    expect(window.trials.start(trialOf())).toBe(true);
    window.trials.stop();
  });

  it("does not start before the core answered, or in a mode the theme has no colors for", async () => {
    const window = open();
    expect(window.trials.start(trialOf())).toBe(false);
    await window.themes.refresh();
    expect(window.trials.start({ ...trialOf(), half: "light" })).toBe(false);
    expect(window.trials.state()).toBeNull();
  });

  it("ends when another window starts one", async () => {
    const window = open();
    await window.themes.refresh();
    window.trials.start(trialOf());
    expect(localStorage.getItem("bridge.themeTrial")).toContain("card-");
    globalThis.window.dispatchEvent(new StorageEvent("storage", { key: "bridge.other", newValue: "x" }));
    globalThis.window.dispatchEvent(new StorageEvent("storage", { key: "bridge.themeTrial", newValue: null }));
    expect(window.trials.state()).not.toBeNull();
    globalThis.window.dispatchEvent(new StorageEvent("storage", { key: "bridge.themeTrial", newValue: "card-x" }));
    expect(window.trials.state()).toBeNull();
    expectStored(window);
  });

  it("works without storage", async () => {
    const window = open();
    await window.themes.refresh();
    const full = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("full"); });
    expect(window.trials.start(trialOf())).toBe(true);
    window.trials.stop();
    full.mockRestore();
  });

  it("D2: every sequence ends in what the core has by then", async () => {
    // 10,000 sequences for a release: THEME_SEQUENCES=10000.
    const runs = Number(process.env.THEME_SEQUENCES ?? 300);
    const core = createMockThemes();
    core.save({ expectedRevision: 0, theme: night });
    let window = open(core);
    await window.themes.refresh();
    let cards = [trialOf()];
    let tried = 0;
    const one = <T,>(from: readonly T[]) => from[Math.floor(next() * from.length)];
    for (let run = 0; run < runs; run += 1) {
      const steps = 1 + Math.floor(next() * 20);
      for (let at = 0; at < steps; at += 1) {
        const before = window.trials.state();
        switch (Math.floor(next() * 9)) {
          // A new draft, or a changed one: a card appears and nothing else happens.
          case 0: cards = [...cards.slice(-5), trialOf(one(["chat-1", "chat-2"]), one(["dark", "light"] as const))]; break;
          case 1: case 2: if (window.trials.start(one(cards))) tried += 1; break;
          case 3: window.trials.stop(); break;
          case 4: window.trials.leave(one(["chat-1", "chat-2"])); break;
          // Stopping a turn does nothing to a trial.
          case 5: expect(window.trials.state()).toBe(before); break;
          // The page, or the core and with it the page, starts again.
          case 6: window.trials.stop(); window = open(core); await window.themes.refresh(); break;
          case 7: await window.themes.pick(one(["dark", "light"] as const), one([null, "ocean", "ember"])); expect(window.trials.state()).toBeNull(); break;
          default: core.select({ expectedRevision: core.list().state.revision, dark: one(["night", "iris"]) }); await window.themes.refresh();
        }
        if (!window.trials.state()) expectStored(window);
      }
      const last = window.trials.state();
      if (last?.chat) {
        window.trials.leave(last.chat);
        expectStored(window);
      }
    }
    expect(tried).toBeGreaterThan(runs / 2);
    expect(core.list().themes).toEqual([night]);
  }, 900_000);

  it("D3: at most one is on over all windows, at every step", () => {
    const runs = Number(process.env.THEME_SEQUENCES ?? 300);
    const listening = new Set<{ from: number; heard: () => void }>();
    const windows = Array.from({ length: 4 }, (_, from) => {
      let worn = false;
      const themes = { state: () => ({ library: { state: { revision: 0 }, themes: [], damaged: [] }, choice: {}, picks: 0 }), subscribe: () => () => {}, preview: (shown: unknown) => { worn = shown !== null; } };
      const trials = createTrials(themes, { state: () => null, subscribe: () => () => {} }, () => {}, {
        started: () => [...listening].filter(each => each.from !== from).forEach(each => each.heard()),
        onStarted: heard => { const mine = { from, heard }; listening.add(mine); return () => listening.delete(mine); },
      });
      return { trials, worn: () => worn };
    });
    const cards = Array.from({ length: 6 }, (_, at) => trialOf(`chat-${at % 3}`));
    for (let step = 0; step < runs * 20; step += 1) {
      const { trials } = windows[Math.floor(next() * 4)];
      const action = next();
      if (action < 0.6) trials.start(cards[Math.floor(next() * 6)]);
      else if (action < 0.8) trials.stop();
      else trials.leave(`chat-${Math.floor(next() * 3)}`);
      const on = windows.filter(each => each.trials.state());
      if (on.length > 1 || windows.some(each => each.worn() !== (each.trials.state() !== null))) throw new Error(`step ${step}: ${on.length} trials are on`);
      expect(listening.size).toBe(on.length);
    }
  });
});
