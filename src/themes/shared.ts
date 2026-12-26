// A theme on a shared page: the body of its `bridge-theme` block, as
// src-tauri/bridge-core/src/themes/share.rs writes it. A page comes from
// somebody else, and from a server, so nothing in it is trusted: what does not
// pass the check of any theme file is not a theme.
import type { ThemeFile } from "../protocol/generated/protocol";
import { checkTheme, isFields, parseThemeText, THEME_LIMITS, ThemeFault } from "./check";
import { themeText } from "./file";
import { themeIdFromName } from "./open";
import { RESERVED_THEME_IDS } from "./roles";

/** Room for 64 KB of CSS, which JSON writes longer, and all the colors. */
export const MAX_SHARED_THEME_BYTES = 192 * 1024;
/** Shared themes carry no id. This one only stands in for it. */
const NO_ID = "shared";

/** The theme in a block, or null when it is not one Bridge accepts. */
export function openSharedTheme(body: string): ThemeFile | null {
  try {
    if (new TextEncoder().encode(body).length > MAX_SHARED_THEME_BYTES) return null;
    const value = parseThemeText(body);
    return isFields(value) ? checkTheme({ ...value, id: NO_ID }) : null;
  } catch (error) {
    if (error instanceof ThemeFault) return null;
    throw error;
  }
}

/** Whether two shared themes are the same, to the last field. */
export const isSameShared = (one: ThemeFile, other: ThemeFile): boolean => themeText(one) === themeText(other);

/** An id for `theme` that no theme here has. */
function freeId(theme: ThemeFile, taken: ReadonlySet<string>): string {
  const base = themeIdFromName(theme.name);
  for (let number = 1; ; number += 1) {
    const end = number === 1 ? "" : `-${number}`;
    const id = `${base.slice(0, THEME_LIMITS.maxIdLength - end.length).replace(/-+$/, "")}${end}`;
    if (!taken.has(id) && !RESERVED_THEME_IDS.has(id)) return id;
  }
}

/** The reader's own copy of a shared theme. Who made it stays on it; without that, it says where it came from. */
export function copyOfShared(theme: ThemeFile, saved: readonly ThemeFile[], link: string | null): ThemeFile {
  const copy: ThemeFile = { ...theme, id: freeId(theme, new Set(saved.map(({ id }) => id))) };
  if (copy.source || !link) return copy;
  try {
    return checkTheme({ ...copy, source: { url: link } });
  } catch {
    // Not a link a theme can hold, as on a test server.
    return copy;
  }
}

/** The copy of `theme` that was added before, if it is still as it came. */
export const addedBefore = (theme: ThemeFile, saved: readonly ThemeFile[]): ThemeFile | undefined =>
  saved.find(each => isSameShared({ ...each, id: NO_ID, source: theme.source ? each.source : undefined }, theme));
