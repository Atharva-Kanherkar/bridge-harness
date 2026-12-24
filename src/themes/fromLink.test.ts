// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { bridgeApi } from "../api";
import type { ThemeFile } from "../protocol/generated/protocol";
import { chooseThemePreference, readThemePreference } from "../theme";
import { addFromLink } from "./fromLink";
import { isThemeLink, themeLink } from "./link";
import { themes } from "./store";

const LINK = "bridge://theme/a/art_0123456789abcdefABCDEFgh";
const night: ThemeFile = { version: 1, id: "shared", name: "Night", appearance: "dark", colors: { canvas: "#101418", text: "#f0f0f0" }, source: { url: "https://pages.example/a/art_1" } };
const saved = () => themes.state().library!.themes;

beforeEach(async () => {
  vi.restoreAllMocks();
  vi.stubGlobal("matchMedia", (media: string) => ({ matches: false, media, addEventListener() {}, removeEventListener() {} }));
  await themes.refresh();
  for (const { id } of saved()) await themes.remove(id);
  await themes.useDefault();
  chooseThemePreference("light");
  vi.spyOn(bridgeApi, "takeLinkedTheme").mockImplementation(async () => structuredClone(night));
});

describe("Add to Bridge", () => {
  it("adds the theme and shows it, and Undo leaves everything as it was", async () => {
    await themes.pick("dark", "ocean");
    const { theme, undo } = await addFromLink(LINK);
    expect(bridgeApi.takeLinkedTheme).toHaveBeenCalledWith({ link: LINK });
    expect(saved()).toEqual([{ ...night, id: "night" }]);
    expect(theme.id).toBe("night");
    expect(themes.state().choice.dark).toBe("night");
    expect(readThemePreference()).toBe("dark");

    await undo();
    expect(saved()).toEqual([]);
    expect(themes.state().choice.dark).toBe("ocean");
    expect(readThemePreference()).toBe("light");
  });

  it("adds it once on a double click, and Undo keeps a copy that was there before", async () => {
    await Promise.all([addFromLink(LINK), addFromLink(LINK)]);
    expect(saved()).toHaveLength(1);
    const again = await addFromLink(LINK);
    await again.undo();
    expect(saved().map(({ id }) => id)).toEqual(["night"]);
  });

  it("keeps a copy the person edited, and a theme and mode they chose since", async () => {
    const { theme, undo } = await addFromLink(LINK);
    await themes.save({ ...theme, name: "My night" }, theme);
    await themes.pick("dark", "ember");
    chooseThemePreference("system");
    await undo();
    expect(saved().map(({ name }) => name)).toEqual(["My night"]);
    expect(themes.state().choice.dark).toBe("ember");
    expect(readThemePreference()).toBe("system");
  });

  it("stays in a mode the theme has, and a failure does not hold up the next link", async () => {
    chooseThemePreference("dark");
    vi.mocked(bridgeApi.takeLinkedTheme).mockRejectedValueOnce(new Error("gone"));
    const failed = addFromLink(LINK);
    const next = addFromLink(LINK);
    await expect(failed).rejects.toThrow("gone");
    await next;
    expect(readThemePreference()).toBe("dark");
    expect(saved()).toHaveLength(1);
  });
});

describe("a theme link", () => {
  it("names a page and which theme of it, and nothing else", () => {
    expect(themeLink("a/art_0123456789abcdefABCDEFgh", 1)).toBe(LINK);
    expect(themeLink("a/art_0123456789abcdefABCDEFgh", 2)).toBe(`${LINK}/2`);
    for (const page of ["a/art_1", "p/pub_token", "../x", ""]) expect(themeLink(page, 1), page).toBeNull();
    for (const link of [`${LINK}/0`, `${LINK}?a=1`, `${LINK}#x`, "https://evil.example/theme", ""]) expect(isThemeLink(link), link).toBe(false);
  });
});
