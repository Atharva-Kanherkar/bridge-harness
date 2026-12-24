// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockAccountStatus, mockBeginAccountSignIn, mockSignOutAccount } from "../../accountMock";
import { bridgeApi } from "../../api";
import { forgetSentCards } from "../../linkCard";
import type { ThemeFile } from "../../protocol/generated/protocol";
import { themes } from "../../themes/store";
import type { Artifact } from "../../types";
import { ShareTheme } from "./ShareTheme";

vi.mock("../../themes/linkPicture", () => ({ linkPicturePng: async ({ colors }: ThemeFile) => `theme ${colors.canvas}` }));

// One place to share a theme, on the mock core and the mock cloud.
let container: HTMLDivElement;
let root: Root;
const settle = (ms = 20) => act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); });
const until = async (what: () => unknown) => { for (let tries = 0; tries < 100 && !what(); tries += 1) await settle(20); expect(what()).toBeTruthy(); };
const named = (name: string) => [...document.querySelectorAll<HTMLElement>("button, [role=radio], [role=switch]")].filter(each => (each.getAttribute("aria-label") ?? each.textContent) === name).pop()!;
const click = async (name: string) => { expect(named(name), name).toBeTruthy(); await act(async () => named(name).click()); await settle(); };
const tick = (label: string) => act(async () => { [...document.querySelectorAll("label")].find(each => each.textContent === label)!.querySelector<HTMLElement>('[role="checkbox"]')!.click(); });
const page = () => document.body.textContent!;
const off = (name: string) => named(name).hasAttribute("disabled");
const tide: ThemeFile = { version: 1, id: "tide", name: "Tide", appearance: "dark", colors: { canvas: "#0b1c22", text: "#e2f1f4" } };
const open = async (theme: ThemeFile = tide) => {
  await act(async () => { await themes.save(structuredClone(theme), null); });
  await act(async () => { root = createRoot(container); root.render(<ShareTheme theme={theme} onClose={() => {}} />); });
  await until(() => named("Everyone in Bridge") || page().includes("needs a Bridge account") || document.querySelector('[role="alert"]'));
};
/** The organization allows pages for these. */
const allows = (audiences: string[], artifacts: "on" | "off" = "on") => {
  const real = bridgeApi.shareTheme;
  vi.spyOn(bridgeApi, "shareTheme").mockImplementation(async params => {
    const page = await real(params);
    return { ...page, artifact: { ...page.artifact, sharingPolicy: { artifacts, audiences, peopleOutsideOrg: false } } as Artifact };
  });
};

beforeEach(async () => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("matchMedia", (media: string) => ({ matches: false, media, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
  forgetSentCards();
  mockBeginAccountSignIn();
  await until(() => mockAccountStatus().state === "signed_in");
  await themes.refresh();
  for (const { id } of themes.state().library!.themes) await themes.remove(id);
  container = document.createElement("div");
  document.body.append(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  mockSignOutAccount();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("sharing a theme", () => {
  it("makes a link only when asked, and turns it off again", async () => {
    const shared = vi.spyOn(bridgeApi, "shareArtifact");
    await open();
    expect(shared, "opening the dialog lets nobody in").not.toHaveBeenCalled();
    expect(off("Make the link"), "whose theme it is comes first").toBe(true);
    await tick("I made this theme, or may share it");
    await click("Make the link");
    await until(() => page().includes("The link is on."));
    expect(shared.mock.calls[0][0]).toMatchObject({ publicLink: "viewer" });
    const write = vi.fn(async () => {});
    vi.stubGlobal("navigator", Object.assign(Object.create(navigator), { clipboard: { writeText: write } }));
    await click("Copy link");
    expect(write.mock.calls).toHaveLength(1);
    await click("Turn off");
    await until(() => page().includes("The link is off."));
    expect(shared.mock.lastCall![0]).toMatchObject({ publicLink: "off" });
  });

  it("shows the theme in the link's preview: before the link can be copied, on a link from before, and after an update", async () => {
    let arrive!: () => void;
    const real = bridgeApi.putArtifactOgImage;
    const put = vi.spyOn(bridgeApi, "putArtifactOgImage").mockImplementationOnce(async (id, png) => { await new Promise<void>(resolve => { arrive = resolve; }); return real(id, png); });
    const lagoon = { ...tide, id: "lagoon", name: "Lagoon" };
    await open(lagoon);
    expect(put, "nobody has a link yet").not.toHaveBeenCalled();
    await tick("I made this theme, or may share it");
    await click("Make the link");
    await until(() => put.mock.calls.length);
    expect(off("Copy link")).toBe(true);
    expect(page()).not.toContain("The link is on.");
    await act(async () => arrive());
    await until(() => page().includes("The link is on."));
    expect(off("Copy link")).toBe(false);

    const again = async (theme: ThemeFile) => {
      await act(async () => root.unmount());
      await act(async () => { root = createRoot(container); root.render(<ShareTheme theme={theme} onClose={() => {}} />); });
      await until(() => named("Everyone in Bridge"));
      await settle();
    };
    forgetSentCards();
    await again(lagoon);
    const changed = { ...lagoon, colors: { canvas: "#201010" } };
    await act(async () => { await themes.save(changed, lagoon); });
    await again(changed);
    const sent = () => put.mock.calls.map(([, png]) => png);
    expect(sent(), "the page still shows the theme as it was").toEqual(["theme #0b1c22", "theme #0b1c22"]);
    await click("Update the page");
    await until(() => sent().length === 3);
    expect(sent()[2]).toBe("theme #201010");
  });

  it("makes the link also when its preview cannot be sent", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(bridgeApi, "putArtifactOgImage").mockRejectedValue(new Error("offline"));
    await open({ ...tide, id: "cove", name: "Cove" });
    await tick("I made this theme, or may share it");
    await click("Make the link");
    await until(() => page().includes("The link is on."));
    expect(document.querySelector('[role="alert"]')).toBeNull();
  });

  it("leaves a page people have as it is until it is told to update it", async () => {
    const shared = vi.spyOn(bridgeApi, "shareTheme");
    const id = "harbor";
    const harbor = { ...tide, id, name: "Harbor" };
    await open(harbor);
    expect(page()).not.toContain("as you shared it before");
    await act(async () => root.unmount());
    await act(async () => { await themes.save({ ...harbor, colors: { canvas: "#201010" } }, harbor); });
    const again = async () => {
      await act(async () => { root = createRoot(container); root.render(<ShareTheme theme={{ ...harbor, colors: { canvas: "#201010" } }} onClose={() => {}} />); });
      await until(() => named("Everyone in Bridge"));
    };
    await again();
    expect(shared.mock.calls.map(([params]) => params)).toEqual([{ themeId: id }, { themeId: id }]);
    expect(page()).toContain("Its page still shows the theme as you shared it before.");
    await click("Update the page");
    await until(() => page().includes("The page shows the theme as it is now."));
    expect(shared.mock.lastCall![0]).toEqual({ themeId: id, update: true, includeCss: false });
    expect(page()).not.toContain("as you shared it before");
    await act(async () => root.unmount());
    await again();
    expect(page()).not.toContain("as you shared it before");
  });

  it("sends CSS that stayed on this Mac only once the person says so", async () => {
    const css = ".chat-markdown { color: red }";
    const theme = { ...tide, id: "reef", name: "Reef", css };
    let kept = true;
    const list = bridgeApi.listThemes;
    vi.spyOn(bridgeApi, "listThemes").mockImplementation(async () => ({ ...await list(), cssKeptHere: kept ? ["reef"] : [] }));
    const real = bridgeApi.shareTheme;
    const shared = vi.spyOn(bridgeApi, "shareTheme").mockImplementation(async params => { if (params.includeCss) kept = false; return real(params); });
    await act(async () => { await themes.save(theme, null); await themes.refresh(); });
    await act(async () => { root = createRoot(container); root.render(<ShareTheme theme={theme} onClose={() => {}} />); });
    await until(() => named("Everyone in Bridge"));
    const text = () => document.querySelector("[data-theme-css-text] pre")?.textContent;
    const box = () => document.querySelector<HTMLElement>('[aria-describedby="share-css"]');
    const everyone = () => named("Everyone in Bridge").getAttribute("aria-disabled");
    expect([text(), everyone(), box()?.getAttribute("aria-checked")], "without its CSS it is only colors").toEqual([undefined, null, "false"]);
    await act(async () => box()!.click());
    expect([text(), everyone()]).toEqual([css, "true"]);
    await tick("I made this theme, or may share it");
    await click("Make the link");
    await until(() => page().includes("The link is on."));
    expect(shared.mock.calls.map(([params]) => params)).toEqual([{ themeId: "reef" }, { themeId: "reef", update: true, includeCss: true }]);
    expect([box(), text()], "from now on it is part of the theme").toEqual([null, css]);
  });

  it("publishes for everyone, with the name only if it is wanted, then brings it up to date and takes it off", async () => {
    const sent = vi.spyOn(bridgeApi, "publishTheme");
    await open();
    await click("Everyone in Bridge");
    await tick("I made this theme, or may share it");
    await click("Publish");
    await until(() => page().includes("Everyone can find it now, under Themes, Explore."));
    expect(sent.mock.calls[0][0]).toEqual({ themeId: "tide", listId: null, mine: true, named: true, listingId: null, includeCss: false });
    expect((await bridgeApi.browseThemeList({})).themes.find(({ theme }) => theme.name === "Tide")?.author).toBe("You");
    expect(off("Publish"), "the list has this very version").toBe(true);
    await act(async () => root.unmount());
    await act(async () => { root = createRoot(container); root.render(<ShareTheme theme={tide} onClose={() => {}} />); });
    await until(() => named("Everyone in Bridge"));
    await click("Everyone in Bridge");
    await tick("I made this theme, or may share it");
    await tick("Show my name with it");
    await click("Publish the new version");
    expect(sent.mock.calls[1][0]).toMatchObject({ named: false, listingId: expect.stringMatching(/^thl_/) });
    expect((await bridgeApi.browseThemeList({})).themes.find(({ theme }) => theme.name === "Tide")?.author).toBeUndefined();
    await click("Take Tide off the list of Everyone in Bridge");
    await until(() => page().includes("Tide is off the list. People who added it keep their copy."));
    expect(off("Publish"), "it can go up again").toBe(false);
  });

  it("says when an admin has to approve it first", async () => {
    vi.spyOn(bridgeApi, "listCloudOwners").mockResolvedValue({ owners: [{ id: "own_team_x", kind: "team", name: "Design", role: "member" }] });
    vi.spyOn(bridgeApi, "publishTheme").mockResolvedValue({ listingId: "thl_x", listId: "own_team_x", name: "Tide", state: "waiting", waiting: true, added: 0 });
    await open();
    await click("Your team");
    expect(page()).toContain("Members of Design find it once an admin approves it.");
    await tick("I made this theme, or may share it");
    await click("Publish");
    await until(() => page().includes("An admin of Design has to approve it first."));
  });

  it("says before anything is pressed what the organization has turned off, and starts on what is open", async () => {
    allows(["people", "team"]);
    await open();
    const way = (name: string) => [named(name).getAttribute("aria-checked"), named(name).getAttribute("aria-disabled"), document.getElementById(named(name).getAttribute("aria-describedby")!)!.textContent];
    const asks = "Your organization has this off. Ask an admin to turn it on.";
    expect(way("Anyone with the link")).toEqual(["false", "true", asks]);
    expect(way("Everyone in Bridge")).toEqual(["false", "true", asks]);
    expect(way("Your team").slice(0, 2)).toEqual(["true", null]);
    await click("Everyone in Bridge");
    expect(way("Everyone in Bridge")[0], "a closed way is not chosen").toBe("false");
  });

  it("with everything off nothing can be pressed", async () => {
    allows([], "off");
    await open();
    expect([off("Make the link"), document.querySelectorAll('[role="radio"][aria-disabled="true"]').length]).toEqual([true, 3]);
  });

  it("keeps a picture or CSS of one's own off the public list only", async () => {
    const picture = { id: "assets/0123456789abcdef.jpg", dim: 20, blur: 0, solid: 86, x: 50, y: 50 };
    for (const own of [{ picture }, { css: ".chat-markdown { color: red }" }]) {
      await open({ ...tide, ...own });
      expect([...document.querySelectorAll('[role="radio"][aria-disabled="true"]')].map(each => each.getAttribute("aria-label"))).toEqual(["Everyone in Bridge"]);
      expect(page()).toContain("can go out by link or to your team, not to everyone for now.");
      await act(async () => root.unmount());
      await themes.remove("tide");
    }
    await open({ ...tide, picture: { ...picture, id: "scene:ridge" } });
    expect(document.querySelectorAll('[role="radio"][aria-disabled="true"]')).toHaveLength(0);
  });

  it("does not offer a list for a theme without a known license", async () => {
    await open({ ...tide, source: { url: "https://example.org/a" } });
    expect(page()).toContain("Bridge does not know under which license this theme was made.");
    expect(named("Everyone in Bridge").getAttribute("aria-disabled")).toBe("true");
  });

  it("needs an account", async () => {
    mockSignOutAccount();
    await open();
    expect(page()).toContain("Sharing needs a Bridge account.");
  });

  it("can be tried again when the page could not be made", async () => {
    vi.spyOn(bridgeApi, "shareTheme").mockRejectedValueOnce(new Error("Bridge Cloud has a problem right now. Try again later."));
    await open();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("Bridge Cloud has a problem");
    await click("Try again");
    await until(() => named("Everyone in Bridge"));
  });
});
