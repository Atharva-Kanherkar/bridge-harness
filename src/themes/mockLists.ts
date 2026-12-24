// The lists of themes without a cloud, for `bun run dev` and component tests.
// The same answers as the server for what the screens do; nothing is kept.
import type { ActOnListedThemeParams, BrowseThemeListParams, ArtifactImage, PublishThemeParams, ReadListedPictureParams, TakeListedThemeParams, ThemeFile, ThemeListing, ThemeListings, ThemeListPage, WaitingThemes } from "../protocol/generated/protocol";
import { halfOf } from "./tokens";

const PAGE = 24;

interface Entry {
  id: string;
  list: string | null;
  mine: boolean;
  added: number;
  /** The name shown with it. */
  author?: string;
  theme: ThemeFile;
  live: ThemeFile | null;
  waiting: ThemeFile | null;
  gone: "withdrawn" | "removed" | null;
  reason?: string;
}

const made = (name: string, canvas: string, text: string, accent: string, appearance: "light" | "dark", publisher?: string): ThemeFile =>
  ({ version: 1, id: "shared", name, appearance, canvas, accent, colors: { canvas, text, accent }, ...(publisher ? { source: { publisher, license: "MIT" } } : {}) });

/** `decides`: whether the person is an admin of a list. */
export function createMockLists(decides: (list: string) => boolean) {
  let next = 0;
  const entry = (list: string | null, theme: ThemeFile, more: Partial<Entry> = {}): Entry => {
    next += 1;
    return { id: `thl_${next.toString(16).padStart(32, "0")}`, list, mine: false, added: 0, theme, live: theme, waiting: null, gone: null, ...more };
  };
  const entries: Entry[] = [
    entry(null, made("Harbor Fog", "#e9eef2", "#1f2b36", "#2f6f9f", "light"), { added: 214, author: "Mina" }),
    entry(null, made("Night Ferry", "#10151f", "#d8e2f0", "#7fb4ff", "dark", "Bridge samples"), { added: 1_310 }),
    entry(null, made("Olive Press", "#1b1d14", "#e6e6d2", "#b7c46a", "dark"), { added: 37 }),
    entry("own_team_eng", made("House Blue", "#0f1a2b", "#dfe8f5", "#5c9dff", "dark"), { added: 6 }),
    entry("own_team_eng", made("Paper Mill", "#f7f3ea", "#33291c", "#a2622a", "light"), { live: null, waiting: made("Paper Mill", "#f7f3ea", "#33291c", "#a2622a", "light") }),
  ];
  const hashOf = (theme: ThemeFile) => JSON.stringify(theme);
  const find = (id: string) => {
    const found = entries.find(each => each.id === id);
    if (!found) throw new Error("This theme or list is not there any more, or you cannot see it.");
    return found;
  };
  const listingOf = ({ id, list, theme, live, waiting, gone, reason, added }: Entry): ThemeListing =>
    ({ listingId: id, ...(list ? { listId: list } : {}), name: theme.name, state: gone ?? (live ? "listed" : waiting ? "waiting" : "rejected"), waiting: !!waiting, ...(reason ? { reason } : {}), added });

  return {
    browse({ listId, sort, mode, query, after }: Partial<BrowseThemeListParams>): ThemeListPage {
      const words = query?.trim().toLowerCase() ?? "";
      const all = entries.filter(each => each.live && !each.gone && each.list === (listId ?? null) && (!mode || halfOf(each.live, mode)) && each.live.name.toLowerCase().includes(words));
      const sorted = sort === "added" ? [...all].sort((a, b) => b.added - a.added) : [...all].reverse();
      const from = Number(after ?? 0);
      return {
        themes: sorted.slice(from, from + PAGE).map(({ id, added, live, author }) => ({ listingId: id, hash: hashOf(live!), added, ...(author ? { author } : {}), theme: structuredClone(live!) })),
        ...(sorted.length > from + PAGE ? { next: String(from + PAGE) } : {}),
        canDecide: !!listId && decides(listId),
      };
    },
    take({ listingId, hash }: TakeListedThemeParams): ThemeFile {
      const found = find(listingId);
      if (!found.live || hashOf(found.live) !== hash) throw new Error("This theme changed since you opened the list, so it was not added. Look at it again.");
      found.added += 1;
      return structuredClone(found.live);
    },
    publish(theme: ThemeFile, { listId, listingId, named }: PublishThemeParams): ThemeListing {
      if (!listId && ((theme.picture && !theme.picture.id.startsWith("scene:")) || theme.css)) throw new Error("Themes with a picture or CSS of your own cannot go on the public list. Share it with a link or with your team instead.");
      const file: ThemeFile = { ...structuredClone(theme), id: "shared" };
      const list = listId ?? null;
      if (entries.some(each => each.id !== listingId && each.live && each.gone !== "withdrawn" && each.list === list && JSON.stringify(each.live.colors) === JSON.stringify(file.colors))) throw new Error("A theme with exactly these colors is on this list already.");
      const known = listingId ? find(listingId) : entry(list, file, { mine: true, live: null });
      if (!listingId) entries.push(known);
      known.theme = file;
      known.reason = undefined;
      known.author = named ? "You" : undefined;
      if (!list || decides(list)) Object.assign(known, { live: file, waiting: null });
      else known.waiting = file;
      return listingOf(known);
    },
    /** Without a cloud there is nobody else whose picture this could be. */
    picture({ picture }: ReadListedPictureParams): ArtifactImage {
      throw new Error(`The picture ${picture} is not on its list any more.`);
    },
    mine: (): ThemeListings => ({ listings: entries.filter(each => each.mine).map(listingOf).reverse() }),
    waiting: (listId: string): WaitingThemes => ({ themes: entries.filter(each => each.list === listId && each.waiting && !each.gone).map(each => ({ listingId: each.id, hash: hashOf(each.waiting!), theme: structuredClone(each.waiting!), isUpdate: !!each.live, authorName: each.mine ? "You" : "Sam" })) }),
    act({ listingId, action, hash, reason }: ActOnListedThemeParams): void {
      const found = find(listingId);
      if (action === "report") return;
      if (action === "withdraw") found.gone = "withdrawn";
      else if (action === "remove") Object.assign(found, { gone: "removed", reason: reason ?? "" });
      else {
        if (!found.waiting || hashOf(found.waiting) !== hash) throw new Error("This theme changed since you opened the list. Look at it again.");
        Object.assign(found, action === "approve" ? { live: found.waiting, waiting: null } : { waiting: null, reason: reason ?? "" });
      }
    },
  };
}
