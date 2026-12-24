// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockAccountStatus, mockBeginAccountSignIn, mockSignOutAccount } from "../../accountMock";
import { bridgeApi } from "../../api";
import { receiveOmarchyTheme, resetOmarchyTheme } from "../../omarchy";
import type { ListedTheme, ThemeListPage } from "../../protocol/generated/protocol";
import { applySkin, applyTheme, readThemePreference } from "../../theme";
import { themeEditor } from "../../themes/editor";
import * as ownPicture from "../../themes/ownPicture";
import { themes } from "../../themes/store";
import { trials } from "../../themes/trying";
import { ThemeEditorHost } from "./ThemeEditorHost";
import { ThemesPage } from "./ThemesPage";
import { TrialBar } from "./TrialBar";

// The Themes page the way a person uses it, on the mock core and the mock cloud.
let container: HTMLDivElement;
let root: Root;
let stop: () => void;
const makeInChat = vi.fn();
const settle = (ms = 20) => act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); });
const until = async (what: () => unknown) => { for (let tries = 0; tries < 100 && !what(); tries += 1) await settle(20); expect(what()).toBeTruthy(); };
const named = (name: string, within: ParentNode = document) =>
  [...within.querySelectorAll<HTMLElement>("button, input, [role=combobox], [role=option], [role=menuitem]")].filter(element => (element.getAttribute("aria-label") ?? element.textContent) === name).pop()!;
const click = async (name: string, within?: ParentNode) => { expect(named(name, within), name).toBeTruthy(); await act(async () => named(name, within).click()); await settle(); };
const choose = async (select: string, option: string) => {
  await act(async () => { named(select).dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 })); named(select).click(); });
  await until(() => named(option));
  await act(async () => { named(option).dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); named(option).click(); });
  await settle(30);
};
const type = async (label: string, value: string) => {
  const input = named(label) as HTMLInputElement;
  await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value); input.dispatchEvent(new Event("input", { bubbles: true })); });
};
const page = () => document.body.textContent!;
const titles = (list: string) => [...document.querySelectorAll(`ul[aria-label="${list}"] [data-theme-tile] p span:first-child`)].map(title => title.textContent);
const listed = () => titles("Themes on Everyone in Bridge");
const saved = () => themes.state().library!.themes;
const own = { version: 1, id: "tide", name: "Tide", appearance: "dark", colors: { canvas: "#0b1c22", text: "#e2f1f4" } } as const;
const item = (name: string, more: Partial<ListedTheme> = {}): ListedTheme => ({ listingId: name, hash: name, added: 0, theme: { ...own, colors: { ...own.colors }, name }, ...more });
const show = async () => {
  await act(async () => { root = createRoot(container); root.render(<><ThemesPage onMakeInChat={makeInChat} /><TrialBar /><ThemeEditorHost /></>); });
  await settle(60);
};

beforeEach(async () => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("matchMedia", (media: string) => ({ matches: false, media, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
  mockBeginAccountSignIn();
  await until(() => mockAccountStatus().state === "signed_in");
  await themes.refresh();
  for (const { id } of saved()) await themes.remove(id);
  await themes.useDefault();
  applyTheme("dark");
  localStorage.setItem("bridge.theme", "dark");
  makeInChat.mockClear();
  container = document.createElement("div");
  document.body.append(container);
  stop = themes.start();
});

afterEach(async () => {
  await act(async () => { trials.stop(); themeEditor.discard(); });
  stop();
  await act(async () => root.unmount());
  container.remove();
  resetOmarchyTheme();
  mockSignOutAccount();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Explore", () => {
  it("starts with the scenes, and shows who published each theme", async () => {
    await show();
    await until(() => listed().length);
    expect(titles("Themes by Bridge")).toEqual(["Monochrome", "Blue", "Purple", "Pink", "Red", "Orange"]);
    expect(named("On now: Monochrome")).toBeTruthy();
    expect(page()).toContain("by Bridge samples, 1.3K people added it");
    await click("Light");
    await until(() => listed().includes("Harbor Fog"));
    expect(titles("Themes by Bridge")).toEqual(["Paper", "Grove", "Ocean", "Ember", "Iris"]);
    expect(page()).toContain("by Mina, 214 people added it");
    expect(page()).toContain("Bridge is in dark mode now. These are for light mode.");
  });

  it("wears a theme on one click, one at a time, and puts it back on the next", async () => {
    await show();
    await click("Try on: Orange");
    expect([trials.state()?.theme.name, themes.state().choice]).toEqual(["Orange", {}]);
    await click("Try on: Blue");
    expect([trials.state()?.theme.name, document.querySelectorAll('[data-theme-tile="trying"]').length]).toEqual(["Blue", 1]);
    await click("Put back: Blue");
    expect(trials.state()).toBeNull();
  });

  it("still shows a theme that dark mode no longer offers to whoever wears it", async () => {
    await themes.pick("dark", "ocean");
    await show();
    expect(titles("Themes by Bridge").at(-1)).toBe("Ocean");
    expect(named("On now: Ocean")).toBeTruthy();
  });

  it("keeps a light theme in light mode, and leaves the system's mode alone", async () => {
    await show();
    await click("Light");
    await click("Try on: Grove");
    await click("Keep it");
    expect([themes.state().choice.light, readThemePreference()]).toEqual(["grove", "light"]);
  });

  it("says why a theme was not kept, and changes nothing", async () => {
    await show();
    vi.spyOn(bridgeApi, "selectThemes").mockRejectedValue(new Error("disk full"));
    await click("Try on: Red");
    await click("Keep it");
    expect(document.querySelector('[data-trial-bar] [role="alert"]')?.textContent).toBeTruthy();
    expect(themes.state().choice).toEqual({});
  });

  it("tries a listed theme without adding it, and adds a copy when it is kept", async () => {
    await show();
    await until(() => named("Try on: Night Ferry"));
    await click("Try on: Night Ferry");
    expect(saved()).toEqual([]);
    await click("Keep it");
    await until(() => page().includes("Night Ferry is yours now, and on."));
    expect(saved().map(({ name, id, source }) => [name, id, source?.publisher])).toEqual([["Night Ferry", "night-ferry", "Bridge samples"]]);
    expect(themes.state().choice.dark).toBe("night-ferry");
    expect(named("On now: Night Ferry")).toBeTruthy();
  });

  it("H10: a theme that changed since is not added", async () => {
    await show();
    await until(() => named("Try on: Olive Press"));
    const real = bridgeApi.takeListedTheme;
    vi.spyOn(bridgeApi, "takeListedTheme").mockImplementation(params => real({ ...params, hash: "another" }));
    await click("Try on: Olive Press");
    await click("Keep it");
    await until(() => page().includes("This theme changed since you opened the list"));
    expect(saved()).toEqual([]);
  });

  it("searches, and shows the answer to the last question, whatever order they come in", async () => {
    const waiting: ((page: ThemeListPage) => void)[] = [];
    vi.spyOn(bridgeApi, "browseThemeList").mockImplementation(() => new Promise(resolve => waiting.push(resolve)));
    await show();
    await choose("Sort by", "Most added");
    expect(waiting).toHaveLength(2);
    await act(async () => waiting[1]({ themes: [item("Second")], canDecide: false }));
    await act(async () => waiting[0]({ themes: [item("First")], canDecide: false }));
    await settle();
    expect(listed()).toEqual(["Second"]);
    vi.mocked(bridgeApi.browseThemeList).mockRestore();
    await type("Search this list", "nothing");
    await until(() => page().includes("No theme here fits that."));
  });

  it("reads on, page by page, in the mode that is shown", async () => {
    const asked: unknown[] = [];
    const names = ["One", "Two", "Three"];
    vi.spyOn(bridgeApi, "browseThemeList").mockImplementation(async ({ after, mode }) => {
      asked.push([mode, after]);
      const at = Number(after ?? 0);
      return { themes: [item(names[at])], ...(at < 2 ? { next: String(at + 1) } : {}), canDecide: false };
    });
    await show();
    await click("Show more");
    await click("Show more");
    expect([listed(), asked, !!named("Show more")]).toEqual([names, [["dark", null], ["dark", "1"], ["dark", "2"]], false]);
  });

  it("without an account the public list is there, and a failure can be tried again", async () => {
    mockSignOutAccount();
    const browse = vi.spyOn(bridgeApi, "browseThemeList").mockRejectedValueOnce(new Error("Bridge Cloud has a problem right now. Try again later."));
    await show();
    await until(() => page().includes("Bridge Cloud has a problem right now."));
    browse.mockRestore();
    await click("Try again");
    await until(() => listed().length === 2);
  });

  it("reports a public theme", async () => {
    const acted = vi.spyOn(bridgeApi, "actOnListedTheme");
    await show();
    await until(() => named("More for Olive Press"));
    await click("More for Olive Press");
    await click("Report");
    await until(() => named("Send report"));
    await type("Why", "Mine");
    await click("Send report");
    await until(() => page().includes("Thank you. We will look at it."));
    expect(acted.mock.calls[0][0]).toMatchObject({ action: "report", reason: "Mine", report: "stolen" });
  });
});

describe("Your team", () => {
  const engineering = () => titles("Themes on Engineering");
  const open = async () => { await show(); await click("Your team"); await until(() => document.querySelector('[role="combobox"][aria-label="Team"]') || engineering().length); if (named("Team")) await choose("Team", "Engineering"); };

  it("asks for a sign-in first", async () => {
    mockSignOutAccount();
    await show();
    await click("Your team");
    await until(() => page().includes("Sign in to see them."));
  });

  it("shows an admin the picture and the CSS of what waits, and lets them try both on", async () => {
    const css = ".chat-markdown { color: red }";
    const picture = { id: "assets/0123456789abcdef.png", dim: 10, blur: 0, solid: 86, x: 50, y: 50 };
    vi.spyOn(bridgeApi, "listWaitingThemes").mockImplementation(async list => ({ themes: list !== "own_team_eng" ? [] : [{ listingId: "thl_w", hash: "w", isUpdate: false, authorName: "Sam", theme: { ...own, colors: { ...own.colors }, name: "Film", css, picture } }] }));
    vi.spyOn(bridgeApi, "readNoteAsset").mockRejectedValue(new Error("not here"));
    const read = vi.spyOn(bridgeApi, "readListedPicture").mockResolvedValue({ sha256: "", mime: "image/png", data: "AA==" });
    await open();
    await until(() => document.querySelector('section[aria-label="Waiting for you"] img[src="data:image/png;base64,AA=="]'));
    expect(read.mock.calls[0]).toEqual([{ listId: "own_team_eng", picture: picture.id }]);
    expect(document.querySelector("[data-theme-css-text] pre")!.textContent).toBe(css);
    await click("Try on Film");
    expect([trials.state()?.theme.css, trials.state()?.keep, saved()]).toEqual([css, undefined, []]);
    await click("Put back Film");
    expect(trials.state()).toBeNull();
  });

  it("stops wearing what was just decided about, and never takes another version for it", async () => {
    let hash = "one";
    const waiting = vi.spyOn(bridgeApi, "listWaitingThemes").mockImplementation(async list => ({ themes: list !== "own_team_eng" || !hash ? [] : [{ listingId: "thl_w", hash, isUpdate: false, authorName: "Sam", theme: { ...own, colors: { ...own.colors }, name: "Film" } }] }));
    vi.spyOn(bridgeApi, "actOnListedTheme").mockImplementation(async () => { hash = hash === "one" ? "two" : ""; });
    await open();
    await until(() => named("Try on Film"));
    await click("Try on Film");
    await click("Approve Film");
    expect(trials.state(), "decided").toBeNull();
    // The next version waits already. It is not on because the one before it was.
    await until(() => named("Try on Film"));
    await click("Try on Film");
    expect(trials.state()?.card).toContain("two");
    await click("Refuse Film");
    await type("Why", "Too dark");
    await click("Refuse");
    await until(() => !named("Try on Film"));
    expect([trials.state(), waiting.mock.calls.length > 2]).toEqual([null, true]);
  });

  it("an admin approves the version they see, refuses with a reason, and removes", async () => {
    const acted = vi.spyOn(bridgeApi, "actOnListedTheme");
    await open();
    await click("Light");
    await until(() => named("Approve Paper Mill"));
    const [shown] = (await bridgeApi.listWaitingThemes("own_team_eng")).themes;
    await click("Refuse Paper Mill");
    expect(named("Refuse").hasAttribute("disabled"), "a refusal needs a reason").toBe(true);
    await click("Cancel");
    await click("Approve Paper Mill");
    await until(() => engineering().includes("Paper Mill"));
    expect(acted.mock.calls).toEqual([[{ listingId: shown.listingId, action: "approve", hash: shown.hash }]]);
    expect(named("Approve Paper Mill")).toBeUndefined();
    await click("More for Paper Mill");
    await click("Remove from the list");
    await type("Why", "Too bright");
    await click("Remove");
    await until(() => !engineering().includes("Paper Mill"));
    expect(acted.mock.lastCall![0]).toMatchObject({ action: "remove", reason: "Too bright" });
  });
});

describe("VS Code", () => {
  it("asks Open VSX nothing before its tab is opened", async () => {
    const search = vi.spyOn(bridgeApi, "searchOpenVsx");
    await show();
    await until(() => listed().length);
    expect(search).not.toHaveBeenCalled();
    await click("VS Code");
    await until(() => named("Add Harbor"));
    expect(document.querySelector('ul[aria-label="Themes found"] li')!.textContent).toContain("bridge-samples, 1.2M downloads, MIT license");
  });

  it("adds a pack, wears it, shows each version under Yours, and removes it whole", async () => {
    await show();
    await click("VS Code");
    await until(() => named("Add Harbor"));
    await click("Add Harbor");
    await until(() => named("Update Harbor"));
    expect(saved().map(({ name }) => name)).toEqual(["Harbor Night", "Harbor Dusk", "Harbor Day"]);
    await click("Yours");
    expect(titles("Your themes")).toEqual(["Harbor Night", "Harbor Dusk", "Harbor Day"]);
    await click("Try on: Harbor Dusk");
    await click("Keep it");
    expect(saved().find(({ id }) => id === themes.state().choice.dark)?.name).toBe("Harbor Dusk");
    await click("More for Harbor Dusk");
    expect(named("Edit"), "an update would undo it").toBeUndefined();
    await click("Delete all 3 of Harbor");
    const ask = document.querySelector('[role="alertdialog"]')!;
    expect(ask.textContent).toContain("You are using this theme");
    await click("Delete", ask);
    expect([saved(), themes.state().choice.dark]).toEqual([[], undefined]);
  });

  it("edits a pack only as a copy, which keeps its author", async () => {
    await show();
    await click("VS Code");
    await until(() => named("Add Paprika"));
    await click("Add Paprika");
    await until(() => named("Update Paprika"));
    await click("Yours");
    await click("More for Paprika");
    await click("Edit a copy");
    await until(() => document.querySelector("[data-theme-editor]"));
    await click("Save theme", document.querySelector("[data-theme-editor]")!);
    const copy = saved().find(theme => theme.name === "Paprika copy")!;
    expect(copy.collection).toBeUndefined();
    expect(copy.source).toMatchObject({ publisher: "bridge-samples", license: "MIT", copyright: "Copyright (c) 2026 Bridge samples" });
  });

  it("can be stopped, and says what went wrong", async () => {
    let answer = (_: unknown) => {};
    await show();
    await click("VS Code");
    await until(() => named("Add Harbor"));
    vi.spyOn(bridgeApi, "downloadOpenVsxPack").mockImplementation(() => new Promise((_, reject) => { answer = reject; }));
    await click("Add Harbor");
    expect((named("Add Paprika") as HTMLButtonElement).disabled).toBe(true);
    await click("Stop adding Harbor");
    await act(async () => answer(new Error("late")));
    await click("Add Paprika");
    await act(async () => answer(new Error("That theme package has too many files.")));
    await settle();
    expect(document.querySelector('[role="alert"]')!.textContent).toBe("That theme package has too many files.");
    expect(saved()).toEqual([]);
  });
});

describe("a theme of one's own", () => {
  it("is asked for in a chat, in the person's words", async () => {
    await show();
    expect(named("Make it in chat").hasAttribute("disabled")).toBe(true);
    await type("Describe the look", "  quiet mountains, dark ");
    await click("Make it in chat");
    expect(makeInChat.mock.calls).toEqual([["Make a theme for Bridge: quiet mountains, dark"]]);
  });

  it("starts from a picture with that picture's colors, and is not saved yet", async () => {
    const id = "assets/0123456789abcdef.jpg";
    vi.spyOn(ownPicture, "keepPicture").mockResolvedValue({ id, pixels: { data: new Uint8Array([20, 60, 90, 255, 200, 120, 60, 255]), width: 2, height: 1 } });
    await show();
    const input = named("Choose a picture for a theme") as HTMLInputElement;
    Object.defineProperty(input, "files", { value: [new File(["x"], "lake.jpg")], configurable: true });
    await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); });
    await until(() => document.querySelector("[data-theme-editor]"));
    const made = themeEditor.state()!;
    expect([made.half, made.theme.picture, saved()]).toEqual(["dark", ownPicture.newPicture(id), []]);
    expect(document.querySelector('[data-theme-editor] [aria-label="Picture"]')).toBeTruthy();
  });

  it("says why a file is no picture", async () => {
    vi.spyOn(ownPicture, "keepPicture").mockRejectedValue(new ownPicture.PictureRefused("Bridge can't read this picture. Try a PNG or a JPEG."));
    await show();
    const input = named("Choose a picture for a theme") as HTMLInputElement;
    Object.defineProperty(input, "files", { value: [new File(["x"], "a.txt")], configurable: true });
    await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); });
    await until(() => page().includes("Bridge can't read this picture."));
    expect(themeEditor.state()).toBeNull();
  });
});

it("says so while Omarchy decides the colors", async () => {
  receiveOmarchyTheme({ available: true, themeName: "Nord", mode: "dark", colors: { background: "#2e3440", foreground: "#d8dee9", accent: "#81a1c1" }, font: null });
  act(() => applySkin("omarchy"));
  await show();
  expect(page()).toContain("Bridge follows your Omarchy theme now.");
  expect(document.querySelector("[data-theme-tile]")).toBeNull();
  act(() => applySkin("graphite"));
});
