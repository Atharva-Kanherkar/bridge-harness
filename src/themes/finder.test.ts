import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenVsxExtension, OpenVsxPack, OpenVsxSearchResult, ThemeFile } from "../protocol/generated/protocol";
import { createThemeFinder } from "./finder";
import { mockOpenVsx } from "./mockThemes";

const [harbor, paprika] = mockOpenVsx.search({ query: "" }).extensions;

/** Open VSX that answers when told to. */
function setup() {
  const searches: Array<{ query: string; sort?: string; answer: (names: string[]) => Promise<void>; fail: (reason: string) => Promise<void> }> = [];
  const downloads: Array<{ id: string; answer: () => Promise<void>; fail: (reason: string) => Promise<void> }> = [];
  const flush = async () => { for (let turn = 0; turn < 10; turn += 1) await Promise.resolve(); };
  const saved: Array<[string, ThemeFile[]]> = [];
  const worn: string[] = [];
  const api = {
    searchOpenVsx: ({ query, sort }: { query: string; sort?: string }) => new Promise<OpenVsxSearchResult>((resolve, reject) => searches.push({
      query, sort,
      answer: names => { resolve({ extensions: names.map(name => ({ ...harbor, id: name })) }); return flush(); },
      fail: reason => { reject(new Error(reason)); return flush(); },
    })),
    downloadOpenVsxPack: (id: string) => new Promise<OpenVsxPack>((resolve, reject) => downloads.push({
      id,
      answer: () => { resolve(mockOpenVsx.download(id)); return flush(); },
      fail: reason => { reject(new Error(reason)); return flush(); },
    })),
  };
  const finder = createThemeFinder(api, {
    savePack: vi.fn(async (id: string, themes: ThemeFile[]) => { saved.push([id, themes]); }),
    putOn: vi.fn(async (theme: ThemeFile) => { worn.push(theme.name); }),
  });
  const found = () => finder.state().found?.map((extension: OpenVsxExtension) => extension.id);
  return { finder, searches, downloads, saved, worn, found, flush };
}

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe("looking for themes", () => {
  it("starts with the most downloaded, and waits until typing stops", async () => {
    const { finder, searches, found } = setup();
    finder.open();
    expect(searches.map(({ query, sort }) => [query, sort])).toEqual([["", "downloads"]]);
    expect(finder.state().searching).toBe(true);
    await searches[0].answer(["a"]);
    expect([found(), finder.state().searching]).toEqual([["a"], false]);
    for (const query of ["n", "no", "nord "]) finder.setQuery(query);
    vi.advanceTimersByTime(349);
    expect(searches).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(searches[1].query).toBe("nord");
    finder.setQuery("nord");
    vi.advanceTimersByTime(400);
    expect(searches).toHaveLength(2);
  });

  it("has one search out at a time and never shows the answer to an older one", async () => {
    const { finder, searches, found } = setup();
    finder.open();
    for (const query of ["a", "ab"]) { finder.setQuery(query); vi.advanceTimersByTime(400); }
    finder.setSort("newest");
    expect(searches).toHaveLength(1);
    await searches[0].answer(["old"]);
    expect([found(), finder.state().searching]).toEqual([undefined, true]);
    expect(searches.slice(1).map(({ query, sort }) => [query, sort])).toEqual([["ab", "newest"]]);
    await searches[1].answer(["new"]);
    expect([found(), finder.state().searching]).toEqual([["new"], false]);
  });

  it("says what went wrong, and asks again when told to", async () => {
    const { finder, searches, found } = setup();
    finder.open();
    await searches[0].fail("Bridge cannot reach Open VSX right now.");
    expect(finder.state()).toMatchObject({ found: null, searching: false, searchError: "Bridge cannot reach Open VSX right now." });
    finder.searchNow();
    expect(finder.state().searchError).toBeNull();
    await searches[1].answer(["a"]);
    expect(found()).toEqual(["a"]);
    finder.searchNow();
    expect(searches).toHaveLength(3);
  });

  it("closed, it is as new, also when an answer comes later", async () => {
    const { finder, searches, found } = setup();
    finder.open();
    finder.setQuery("x");
    finder.close();
    vi.advanceTimersByTime(400);
    await searches[0].answer(["late"]);
    expect(finder.state()).toMatchObject({ query: "", found: null, searching: false });
    expect(searches).toHaveLength(1);
    finder.open();
    await searches[1].answer(["a"]);
    expect(found()).toEqual(["a"]);
  });
});

describe("adding a theme", () => {
  it("saves the whole pack at once and wears the first of it that fits the mode", async () => {
    const { finder, downloads, saved, worn } = setup();
    const done = finder.add(harbor, "light");
    expect(finder.state().adding).toBe(harbor.id);
    await Promise.resolve();
    await downloads[0].answer();
    await done;
    expect(saved.map(([id, themes]) => [id, themes.map(theme => theme.name)])).toEqual([["open-vsx:bridge-samples.harbor", ["Harbor Night", "Harbor Dusk", "Harbor Day"]]]);
    expect([worn, finder.state().adding]).toEqual([["Harbor Day"], null]);
  });

  it.each(["cancel", "close"] as const)("leaves nothing behind after %s, whatever arrives later", async how => {
    const { finder, downloads, saved, worn, flush } = setup();
    const done = finder.add(harbor, "dark");
    await flush();
    finder[how]();
    expect(finder.state().adding).toBeNull();
    await downloads[0].answer();
    await done;
    expect([saved, worn, finder.state().addError]).toEqual([[], [], null]);
  });

  it("downloads the next only when the cancelled one has ended, and skips one cancelled while it waited", async () => {
    const { finder, downloads, saved, flush } = setup();
    const all = [finder.add(harbor, "dark")];
    await flush();
    finder.cancel();
    all.push(finder.add(paprika, "dark"));
    finder.cancel();
    all.push(finder.add(paprika, "dark"));
    await flush();
    expect(downloads.map(({ id }) => id)).toEqual([harbor.id]);
    await downloads[0].fail("gone");
    expect(downloads.map(({ id }) => id)).toEqual([harbor.id, paprika.id]);
    expect(finder.state()).toMatchObject({ adding: paprika.id, addError: null });
    await downloads[1].answer();
    await Promise.all(all);
    expect(saved.map(([id]) => id)).toEqual(["open-vsx:bridge-samples.paprika"]);
  });

  it("says why a theme was not added", async () => {
    const { finder, downloads, saved, flush } = setup();
    const done = finder.add(harbor, "dark");
    await flush();
    await downloads[0].fail("That theme package has too many files.");
    await done;
    expect(finder.state()).toMatchObject({ adding: null, addError: "That theme package has too many files." });
    expect(saved).toEqual([]);
  });
});
