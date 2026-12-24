// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bridgeApi } from "../../api";
import * as externalLinks from "../../externalLinks";
import { receiveOmarchyTheme, resetOmarchyTheme } from "../../omarchy";
import type { ThemeFile } from "../../protocol/generated/protocol";
import { applySkin, applyTheme } from "../../theme";
import { themeText } from "../../themes/file";
import { randomThemes } from "../../themes/measure";
import { copyOfShared, openSharedTheme } from "../../themes/shared";
import { themes } from "../../themes/store";
import type { ArtifactReading } from "../../types";
import * as assets from "../notes/editor/assets";
import { SharedThemeBlock } from "./SharedTheme";

// Adding a theme from somebody's page, the way a person does, on the mock core.
const LINK = "https://pages.bridge.test/a/art_1";
let host: HTMLDivElement;
let root: Root;
/** What the page says now, for whoever reads it. */
let onPage: string;
let stop: () => void;
const bodyOf = ({ id: _id, ...shared }: ThemeFile) => JSON.stringify(shared);
const pageOf = (body: string) => `A color theme.\n\n\`\`\`bridge-theme\n${body}\n\`\`\`\n`;
const settle = (ms = 0) => act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); });
const button = (label: string) => [...host.querySelectorAll("button")].find(each => each.textContent === label);
const click = async (label: string) => { expect(button(label), `${label} in ${host.textContent}`).toBeTruthy(); await act(async () => button(label)!.click()); await settle(); };
const saved = () => themes.state().library!.themes;
const show = async (body: string, onChanged = vi.fn()) => {
  await act(async () => root.render(<SharedThemeBlock body={body} artifactId="art_1" onChanged={onChanged} />));
  await settle();
  return onChanged;
};
const night: ThemeFile = { version: 1, id: "night", name: "Night", appearance: "dark", colors: { canvas: "#101418", text: "#f0f0f0" }, variants: { light: { canvas: "#ffffff", text: "#101010" } }, source: { publisher: "Ana", license: "MIT", copyright: "Copyright (c) Ana", url: "https://a.b/night" } };

beforeEach(async () => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("matchMedia", (media: string) => ({ matches: false, media, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
  await themes.refresh();
  for (const { id } of saved()) await themes.remove(id);
  await themes.useDefault();
  applyTheme("dark");
  stop = themes.start();
  vi.spyOn(bridgeApi, "readArtifact").mockImplementation(async () => ({ markdown: pageOf(onPage), artifact: { links: { webUrl: LINK } } }) as ArtifactReading);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  stop();
  await act(async () => root.unmount());
  host.remove();
  resetOmarchyTheme();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("a theme on a shared page", () => {
  it("shows both modes and the credit, changes nothing by itself, and is on after one press", async () => {
    onPage = bodyOf(night);
    const open = vi.spyOn(externalLinks, "openExternalUrl").mockResolvedValue(undefined as never);
    const before = themes.state();
    await show(onPage);
    expect([...host.querySelectorAll("[data-theme-half]")].map(half => half.getAttribute("aria-label"))).toEqual(["Night in light mode", "Night in dark mode"]);
    expect(host.querySelector("[data-theme-credit]")!.textContent).toContain("By Ana, MIT licenseCopyright (c) Ana");
    await act(async () => host.querySelector<HTMLAnchorElement>("[data-theme-credit] a")!.click());
    expect(open.mock.calls).toEqual([["https://a.b/night"]]);
    expect(themes.state()).toEqual(before);

    await click("Add and use");
    expect(saved()).toEqual([{ ...night, id: "night" }]);
    expect(themes.state().choice).toEqual({ light: "night", dark: "night" });
    expect(button("Added")?.disabled).toBe(true);

    // Not worn any more, but still here: it is put on, not added a second time.
    await act(async () => { await themes.useDefault(); });
    await click("Use it");
    expect([saved().length, themes.state().choice.dark]).toEqual([1, "night"]);
  });

  it("brings its picture along, and adds nothing when the picture is gone", async () => {
    const picture = { id: "assets/0123456789abcdef.webp", dim: 10, blur: 0, solid: 86, x: 50, y: 50 };
    onPage = bodyOf({ ...night, picture });
    const images = [{ sha256: `0123456789abcdef${"0".repeat(48)}`, shortHash: "0123456789abcdef", mime: "image/webp", size: 4 }];
    vi.mocked(bridgeApi.readArtifact).mockImplementation(async () => ({ markdown: pageOf(onPage), artifact: { links: { webUrl: LINK } }, images }) as unknown as ArtifactReading);
    const read = vi.spyOn(bridgeApi, "readArtifactImage").mockResolvedValue({ mime: "image/webp", data: btoa("RIFF") } as never);
    vi.spyOn(bridgeApi, "readNoteAsset").mockRejectedValue(new Error("not here"));
    const kept = vi.spyOn(assets, "uploadAsset").mockResolvedValue("assets/fedcba9876543210.webp");
    await act(async () => root.render(<SharedThemeBlock body={onPage} artifactId="art_1" images={images} />));
    await settle();
    // It is seen before anything is added.
    expect([...host.querySelectorAll("[data-theme-half] img")].map(each => each.getAttribute("src"))).toEqual(Array(2).fill(`data:image/webp;base64,${btoa("RIFF")}`));
    expect([read.mock.calls, saved()]).toEqual([[["art_1", images[0].sha256]], []]);
    await click("Add and use");
    expect(read).toHaveBeenCalledTimes(2);
    expect([kept.mock.calls[0][0].type, saved()[0].picture]).toEqual(["image/webp", { ...picture, id: "assets/fedcba9876543210.webp" }]);

    await act(async () => { await themes.remove("night"); });
    images.length = 0;
    await show(onPage);
    await click("Add and use");
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("is not on its page any more");
    expect(saved()).toEqual([]);
  });

  it("shows its CSS to read, and brings it along", async () => {
    const css = ".chat-markdown { color: red }";
    onPage = bodyOf({ ...night, css });
    await show(onPage);
    expect(host.querySelector("[data-theme-css-text] pre")?.textContent).toBe(css);
    await click("Add and use");
    expect(saved()[0].css).toBe(css);
  });

  it("F13: adds what was shown, or shows what changed first, in 50 of 50 tries", { timeout: 60_000 }, async () => {
    const random = randomThemes(50);
    for (let run = 0; run < 50; run += 1) {
      const [shown, changed] = [random(), random()];
      onPage = bodyOf(shown);
      const onChanged = await show(onPage);
      onPage = bodyOf(changed);
      const count = saved().length;
      await click("Add and use");
      expect(saved(), "a theme nobody looked at is not added").toHaveLength(count);
      expect(host.querySelector('[role="alert"]')?.textContent).toContain("changed a moment ago");
      expect(onChanged).toHaveBeenCalledTimes(1);
      // The page draws again with what it says now.
      await show(onPage);
      await click("Add and use");
      const added = saved().find(theme => theme.id === (themes.state().choice.dark ?? themes.state().choice.light))!;
      expect(themeText(added)).toBe(themeText(copyOfShared(openSharedTheme(bodyOf(changed))!, saved().filter(theme => theme !== added), LINK)));
      await act(async () => { await themes.remove(added.id); await themes.useDefault(); });
    }
  });

  it("F5: what happens to the page later does not reach the copy", { timeout: 60_000 }, async () => {
    const random = randomThemes(5);
    onPage = bodyOf(night);
    await show(onPage);
    await click("Add and use");
    const [copy] = saved();
    const [bytes, choice] = [themeText(copy), themes.state().choice];
    for (let run = 0; run < 50; run += 1) {
      onPage = run % 3 ? bodyOf(random()) : "gone";
      if (run % 5 === 0) vi.mocked(bridgeApi.readArtifact).mockRejectedValueOnce(new Error("You don't have access to this page."));
      await show(onPage);
      await act(async () => { await themes.refresh(); });
      expect([themeText(saved()[0]), saved().length, themes.state().choice]).toEqual([bytes, 1, choice]);
    }
  });

  it("says why it could not be added, and tries again", async () => {
    onPage = bodyOf(night);
    await show(onPage);
    vi.mocked(bridgeApi.readArtifact).mockRejectedValueOnce(new Error("You don't have access to this page."));
    await click("Add and use");
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("access");
    expect(saved()).toEqual([]);
    await click("Add and use");
    expect([saved().length, host.querySelector('[role="alert"]')]).toEqual([1, null]);
  });

  it("shows the code of a block that is no theme, with nothing to add", async () => {
    await show('{"version":1,"name":"Night","css":"body{background:url(x)}"}');
    expect(host.querySelector("pre")?.textContent).toContain("url(x)");
    expect([host.querySelector("section"), button("Add and use")]).toEqual([null, undefined]);
  });

  it("says so when Omarchy decides the colors", async () => {
    receiveOmarchyTheme({ available: true, themeName: "Nord", mode: "dark", colors: { background: "#2e3440", foreground: "#d8dee9", accent: "#81a1c1" }, font: null });
    act(() => applySkin("omarchy"));
    await show(bodyOf(night));
    expect(host.textContent).toContain("Bridge follows your Omarchy theme now");
    act(() => applySkin("graphite"));
  });

  it("on a page of this Mac asks no server", async () => {
    const { source: _source, ...plain } = night;
    await act(async () => root.render(<SharedThemeBlock body={bodyOf(plain)} />));
    await click("Add and use");
    expect(bridgeApi.readArtifact).not.toHaveBeenCalled();
    expect(saved()).toEqual([{ ...plain, id: "night" }]);
  });
});
