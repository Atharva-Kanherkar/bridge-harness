// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockAccountStatus, mockBeginAccountSignIn, mockSignOutAccount } from "../../accountMock";
import { bridgeApi } from "../../api";
import type { ListedTheme, ThemeListPage } from "../../protocol/generated/protocol";
import { applyTheme } from "../../theme";
import { themes } from "../../themes/store";
import { AppearancePage } from "../settings/AppearancePage";

// Lists of themes the way a person uses them, from Settings, on the mock cloud.
let container: HTMLDivElement;
let root: Root;
let stop: () => void;
const settle = (ms = 20) => act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); });
const until = async (what: () => unknown) => { for (let tries = 0; tries < 100 && !what(); tries += 1) await settle(20); expect(what()).toBeTruthy(); };
const named = (name: string, within: ParentNode = document) =>
  [...within.querySelectorAll<HTMLElement>("button, input, [role=combobox], [role=option], [role=menuitem], [role=checkbox]")].filter(element => (element.getAttribute("aria-label") ?? element.textContent) === name).pop()!;
const click = async (name: string) => { expect(named(name), name).toBeTruthy(); await act(async () => named(name).click()); await settle(); };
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
const listed = () => [...document.querySelectorAll('[aria-label^="Themes on"] [data-slot="list-row-title"]')].map(title => title.textContent);
const saved = () => themes.state().library!.themes;
const open = async (list: string) => { await click("Find themes"); await until(() => named("Where to look")); await choose("Where to look", list); await until(() => listed().length || page().includes("No theme here")); };
const own = { version: 1, id: "tide", name: "Tide", appearance: "dark", colors: { canvas: "#0b1c22", text: "#e2f1f4" } } as const;

beforeEach(async () => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("matchMedia", (media: string) => ({ matches: false, media, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
  mockBeginAccountSignIn();
  await until(() => mockAccountStatus().state === "signed_in");
  await themes.refresh();
  for (const { id } of saved()) await themes.remove(id);
  await themes.useDefault();
  applyTheme("light");
  container = document.createElement("div");
  document.body.append(container);
  stop = themes.start();
  await act(async () => { root = createRoot(container); root.render(<AppearancePage />); });
  await settle(60);
});

afterEach(async () => {
  stop();
  await act(async () => root.unmount());
  container.remove();
  mockSignOutAccount();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("a list of themes", () => {
  it("shows who made each theme and how many added it, and searches by name, mode and order", async () => {
    await open("Everyone in Bridge");
    expect(listed()).toEqual(["Olive Press", "Night Ferry", "Harbor Fog"]);
    expect(page()).toContain("Dark, by Bridge samples, MIT license, 1.3K people added it");
    await choose("Sort by", "Most added");
    await until(() => listed()[0] === "Night Ferry");
    await choose("Mode", "Light");
    await until(() => listed().length === 1);
    expect(listed()).toEqual(["Harbor Fog"]);
    await type("Search this list", "ferry");
    await until(() => page().includes("No theme here fits that."));
  });

  it("adds a copy of what was shown and wears it, and changes nothing before", async () => {
    await open("Everyone in Bridge");
    expect([saved(), themes.state().choice]).toEqual([[], {}]);
    await click("Add Night Ferry");
    await until(() => page().includes("Night Ferry is yours now, and on."));
    expect(saved().map(({ name, id, source }) => [name, id, source?.publisher])).toEqual([["Night Ferry", "night-ferry", "Bridge samples"]]);
    expect(themes.state().choice.dark).toBe("night-ferry");
  });

  it("H10: a theme that changed since is not added", async () => {
    await open("Everyone in Bridge");
    const real = bridgeApi.takeListedTheme;
    vi.spyOn(bridgeApi, "takeListedTheme").mockImplementation(params => real({ ...params, hash: "another" }));
    await click("Add Harbor Fog");
    await until(() => page().includes("This theme changed since you opened the list"));
    expect(saved()).toEqual([]);
  });

  it("shows the answer to the last question, whatever order they come in", async () => {
    const waiting: ((page: ThemeListPage) => void)[] = [];
    const item = (name: string): ListedTheme => ({ listingId: name, hash: name, added: 0, theme: { ...own, colors: { ...own.colors }, name } });
    vi.spyOn(bridgeApi, "browseThemeList").mockImplementation(() => new Promise(resolve => waiting.push(resolve)));
    await click("Find themes");
    await until(() => named("Where to look"));
    await choose("Where to look", "Everyone in Bridge");
    await choose("Sort by", "Most added");
    expect(waiting).toHaveLength(2);
    await act(async () => waiting[1]({ themes: [item("Second")], canDecide: false }));
    await act(async () => waiting[0]({ themes: [item("First")], canDecide: false }));
    await settle();
    expect(listed()).toEqual(["Second"]);
  });

  it("reads on, page by page", async () => {
    const asked: (string | null | undefined)[] = [];
    const names = ["One", "Two", "Three"];
    vi.spyOn(bridgeApi, "browseThemeList").mockImplementation(async ({ after }) => {
      asked.push(after);
      const at = Number(after ?? 0);
      return { themes: [{ listingId: names[at], hash: "", added: 0, theme: { ...own, colors: { ...own.colors }, name: names[at] } }], ...(at < 2 ? { next: String(at + 1) } : {}), canDecide: false };
    });
    await open("Everyone in Bridge");
    await click("Show more");
    await click("Show more");
    expect([listed(), asked, !!named("Show more")]).toEqual([names, [null, "1", "2"], false]);
  });

  it("without an account the public list is there, and a failure can be tried again", async () => {
    mockSignOutAccount();
    const browse = vi.spyOn(bridgeApi, "browseThemeList").mockRejectedValueOnce(new Error("Bridge Cloud has a problem right now. Try again later."));
    await click("Find themes");
    await until(() => named("Where to look"));
    await choose("Where to look", "Everyone in Bridge");
    await until(() => page().includes("Bridge Cloud has a problem right now."));
    browse.mockRestore();
    await click("Try again");
    await until(() => listed().length === 3);
  });

  it("reports a public theme", async () => {
    const acted = vi.spyOn(bridgeApi, "actOnListedTheme");
    await open("Everyone in Bridge");
    await click("More for Olive Press");
    await click("Report");
    await until(() => named("Send report"));
    await type("Why", "Mine");
    await click("Send report");
    await until(() => page().includes("Thank you. We will look at it."));
    expect(acted.mock.calls[0][0]).toMatchObject({ action: "report", reason: "Mine", report: "stolen" });
  });

  it("an admin approves the version they see, refuses with a reason, and removes", async () => {
    const acted = vi.spyOn(bridgeApi, "actOnListedTheme");
    await open("Engineering");
    await until(() => named("Approve Paper Mill"));
    const [shown] = (await bridgeApi.listWaitingThemes("own_team_eng")).themes;
    await click("Refuse Paper Mill");
    expect(named("Refuse").hasAttribute("disabled"), "a refusal needs a reason").toBe(true);
    await click("Cancel");
    await click("Approve Paper Mill");
    await until(() => listed().includes("Paper Mill"));
    expect(acted.mock.calls).toEqual([[{ listingId: shown.listingId, action: "approve", hash: shown.hash }]]);
    expect(named("Approve Paper Mill")).toBeUndefined();
    await click("More for Paper Mill");
    await click("Remove from the list");
    await type("Why", "Too bright");
    await click("Remove");
    await until(() => !listed().includes("Paper Mill"));
    expect(acted.mock.lastCall![0]).toMatchObject({ action: "remove", reason: "Too bright" });
  });
});

describe("publishing", () => {
  const start = async () => {
    await act(async () => { await themes.save(structuredClone(own), null); });
    await settle(30);
    await click("More for Tide");
    await click("Publish to a list");
    await until(() => named("List"));
  };

  it("asks who made it, puts it on the public list, then brings it up to date and takes it off", async () => {
    const sent = vi.spyOn(bridgeApi, "publishTheme");
    await start();
    expect(page()).toContain("Anyone can find it and add a copy, without an account. Your name is not shown.");
    expect(named("Publish").hasAttribute("disabled")).toBe(true);
    await act(async () => document.querySelector<HTMLElement>('[role="checkbox"]')!.click());
    await click("Publish");
    await until(() => page().includes("Tide is on the list now."));
    expect(sent.mock.calls[0][0]).toEqual({ themeId: "tide", listId: null, mine: true, listingId: null });
    expect(page()).toContain("Everyone in Bridge. On the list. Nobody added it yet");
    expect(named("Publish").hasAttribute("disabled"), "the list has this very version").toBe(true);
    await click("Close");
    await click("More for Tide");
    await click("Publish to a list");
    await until(() => named("Publish the new version"));
    await act(async () => document.querySelector<HTMLElement>('[role="checkbox"]')!.click());
    await click("Publish the new version");
    expect(sent.mock.calls[1][0].listingId).toMatch(/^thl_/);
    await click("Take Tide off the list");
    await until(() => page().includes("Tide is off the list. People who added it keep their copy."));
    expect(named("Publish").hasAttribute("disabled"), "it can go up again").toBe(false);
  });

  it("says when an admin has to approve it first", async () => {
    vi.spyOn(bridgeApi, "listCloudOwners").mockResolvedValue({ owners: [{ id: "own_team_x", kind: "team", name: "Design", role: "member" }] });
    vi.spyOn(bridgeApi, "publishTheme").mockResolvedValue({ listingId: "thl_x", listId: "own_team_x", name: "Tide", state: "waiting", waiting: true, added: 0 });
    await start();
    await choose("List", "Design");
    expect(page()).toContain("Members of Design can find it after an admin approves it.");
    await act(async () => document.querySelector<HTMLElement>('[role="checkbox"]')!.click());
    await click("Publish");
    await until(() => page().includes("An admin of Design has to approve it first."));
  });

  it("says that publishing needs an account, and goes on after a sign-in", async () => {
    mockSignOutAccount();
    await act(async () => { await themes.save(structuredClone(own), null); });
    await settle(30);
    await click("More for Tide");
    await click("Publish to a list");
    await until(() => page().includes("Publishing needs a Bridge account. Sign in under Settings, Account, then try again."));
    expect(named("Publish").hasAttribute("disabled")).toBe(true);
    mockBeginAccountSignIn();
    await until(() => mockAccountStatus().state === "signed_in");
    await click("Try again");
    await until(() => named("List"));
  });

  it("does not offer a list for a theme without a known license", async () => {
    await act(async () => { await themes.save({ ...structuredClone(own), source: { url: "https://example.org/a" } }, null); });
    await settle(30);
    await click("More for Tide");
    await click("Publish to a list");
    await until(() => page().includes("Bridge does not know under which license this theme was made"));
    expect(named("Publish").hasAttribute("disabled")).toBe(true);
  });
});
