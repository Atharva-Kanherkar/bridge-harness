// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bridgeApi } from "../../api";
import { applyTheme } from "../../theme";
import { themeEditor } from "../../themes/editor";
import { themes } from "../../themes/store";
import { AppearancePage } from "../settings/AppearancePage";
import { ThemeEditorHost } from "./ThemeEditorHost";

// Adding a theme the way a person does, from Settings, on the mock core.
let container: HTMLDivElement;
let root: Root;
let stop: () => void;
const settle = (ms = 20) => act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); });
const until = async (what: () => unknown) => { for (let tries = 0; tries < 100 && !what(); tries += 1) await settle(20); expect(what()).toBeTruthy(); };
const named = (name: string, within: ParentNode = document) =>
  [...within.querySelectorAll<HTMLElement>("button, input, [role=combobox], [role=option], [role=menuitem]")].find(element => (element.getAttribute("aria-label") ?? element.textContent) === name)!;
const click = async (name: string, within?: ParentNode) => { expect(named(name, within), name).toBeTruthy(); await act(async () => named(name, within).click()); await settle(); };
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
const cards = (half: "light" | "dark") => [...container.querySelectorAll(`[aria-labelledby="theme-${half}"] [role="radio"]`)];
const worn = (half: "light" | "dark") => cards(half).find(card => card.getAttribute("aria-checked") === "true")!.textContent;
const saved = () => themes.state().library!.themes.map(theme => theme.name);

beforeEach(async () => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("matchMedia", (media: string) => ({ matches: false, media, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
  await themes.refresh();
  for (const { id } of themes.state().library!.themes) await themes.remove(id);
  await themes.useDefault();
  applyTheme("light");
  container = document.createElement("div");
  document.body.append(container);
  stop = themes.start();
  await act(async () => { root = createRoot(container); root.render(<><AppearancePage /><ThemeEditorHost /></>); });
  await settle(60);
  await click("Find themes");
  await until(() => dialog()?.querySelector('[aria-label="Themes found"]'));
});

afterEach(async () => {
  await act(async () => { themeEditor.discard(); });
  stop();
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("finding themes", () => {
  it("shows who made each one and under which license", () => {
    const [first] = dialog()!.querySelectorAll("li");
    expect(first.textContent).toContain("Harbor");
    expect(first.textContent).toContain("bridge-samples, 1.2M downloads, MIT license");
  });

  it("adds a pack as one card with a choice of versions, wears it, and removes it whole", async () => {
    await click("Add Harbor");
    await until(() => named("Update Harbor"));
    expect(saved()).toEqual(["Harbor Night", "Harbor Dusk", "Harbor Day"]);
    expect(cards("dark").filter(card => card.textContent === "Harbor")).toHaveLength(1);
    expect([worn("light"), worn("dark")]).toEqual(["Harbor", "Graphite"]);
    await click("Close", dialog()!);
    expect(container.textContent).not.toContain("Harbor comes in");
    await act(async () => (cards("dark").find(card => card.textContent === "Harbor") as HTMLElement).click());
    await settle();
    expect(container.textContent).toContain("Harbor comes in 2 versions");
    await act(async () => { named("Version of Harbor, in dark mode").dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 })); named("Version of Harbor, in dark mode").click(); });
    await until(() => named("Harbor Dusk"));
    await act(async () => { named("Harbor Dusk").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); named("Harbor Dusk").click(); });
    await settle(40);
    expect(themes.state().library!.themes.find(theme => theme.id === themes.state().choice.dark)?.name).toBe("Harbor Dusk");
    expect(container.textContent).toContain("3 themes by bridge-samples, MIT license");
    await click("More for Harbor");
    await click("Delete");
    expect(document.querySelector('[role="alertdialog"]')!.textContent).toContain("You are using this theme");
    await click("Delete", document.querySelector('[role="alertdialog"]')!);
    expect([saved(), worn("dark")]).toEqual([[], "Graphite"]);
  });

  it("adding again changes nothing", async () => {
    await click("Add Paprika");
    await until(() => named("Update Paprika"));
    const once = structuredClone(themes.state().library!.themes);
    const { choice } = themes.state();
    expect(once.map(theme => theme.name)).toEqual(["Paprika"]);
    await click("Update Paprika");
    await until(() => named("Update Paprika") && !named("Stop adding Paprika"));
    expect([themes.state().library!.themes, themes.state().choice]).toEqual([once, choice]);
  });

  it("edits a pack only as a copy, which keeps its author", async () => {
    await click("Add Paprika");
    await until(() => named("Update Paprika"));
    await click("Close", dialog()!);
    await click("More for Paprika");
    expect(named("Edit")).toBeUndefined();
    await click("Edit a copy of Paprika");
    await until(() => document.querySelector("[data-theme-editor]"));
    await click("Save theme", document.querySelector("[data-theme-editor]")!);
    const copy = themes.state().library!.themes.find(theme => theme.name === "Paprika copy")!;
    expect(copy.collection).toBeUndefined();
    expect(copy.source).toMatchObject({ publisher: "bridge-samples", license: "MIT", copyright: "Copyright (c) 2026 Bridge samples" });
  });

  it("can be stopped, and says what went wrong", async () => {
    let answer = (_: unknown) => {};
    vi.spyOn(bridgeApi, "downloadOpenVsxPack").mockImplementation(() => new Promise((_, reject) => { answer = reject; }));
    await click("Add Harbor");
    expect((named("Add Paprika") as HTMLButtonElement).disabled).toBe(true);
    await click("Stop adding Harbor");
    await act(async () => answer(new Error("late")));
    await click("Add Paprika");
    await act(async () => answer(new Error("That theme package has too many files.")));
    await settle();
    expect(dialog()!.querySelector('[role="alert"]')!.textContent).toBe("That theme package has too many files.");
    expect(saved()).toEqual([]);
  });

  it("says when nothing was found, and when Open VSX is away", async () => {
    const search = vi.spyOn(bridgeApi, "searchOpenVsx").mockResolvedValueOnce({ extensions: [] }).mockRejectedValueOnce(new Error("Bridge cannot reach Open VSX right now."));
    const form = dialog()!.querySelector("form")!;
    const submit = () => act(async () => { form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    await submit();
    await until(() => dialog()!.textContent!.includes("Nothing found that Bridge can add"));
    await submit();
    await until(() => dialog()!.querySelector('[role="alert"]'));
    search.mockRestore();
    await click("Try again");
    await until(() => named("Add Harbor"));
  });
});
