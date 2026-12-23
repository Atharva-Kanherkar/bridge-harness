// What a listed theme is made of. The check is the app's own
// (src/themes/check.ts), so a list never holds a theme a Mac would refuse.

import type { ThemeFile } from "../../src/protocol/generated/protocol";
import { checkTheme, isFields, ThemeFault } from "../../src/themes/check";
import { themeText } from "../../src/themes/file";
import { sha256Hex } from "./bytes";
import { HttpError } from "./http";

/** Room for 64 KB of CSS, which JSON writes longer, and all the colors. */
export const MAX_THEME_BYTES = 192 * 1024;
/** Licenses that let a theme be copied: the list Open VSX imports go by (`open_vsx/pack.rs` LICENSES). */
export const THEME_LICENSES: readonly string[] = ["0BSD", "Apache-2.0", "BSD-2-Clause", "BSD-3-Clause", "CC0-1.0", "ISC", "MIT", "MPL-2.0", "Unlicense"];
/** Listed themes carry no id: every copy gets its own. */
const NO_ID = "shared";
const MAX_PHRASES = 8;

/** What a list shows of a theme: everything but its code colors. */
export type ThemeCard = Omit<ThemeFile, "id" | "syntax" | "collection">;

export interface CheckedTheme {
  hash: string;
  body: string;
  /** Two themes that look the same have the same one, whatever they are called. */
  colors: string;
  name: string;
  light: 0 | 1;
  dark: 0 | 1;
  card: string;
  /** The picture of somebody's own that it needs, as the theme names it. */
  picture: string | null;
}

const refuse = (code: string, detail: string) => new HttpError(400, code, detail);
const encoder = new TextEncoder();

/**
 * The theme somebody sent, checked and written the one way a theme is written.
 * A picture or CSS of somebody's own goes only where an admin looks at it first,
 * so the list for everyone (`open`) takes neither.
 */
export async function checkSubmission(value: unknown, mine: unknown, open: boolean): Promise<CheckedTheme> {
  if (typeof mine !== "boolean") throw refuse("bad_request", "body.mine: expected a boolean");
  let theme: ThemeFile;
  try {
    theme = checkTheme(isFields(value) ? { ...value, id: NO_ID } : value);
  } catch (error) {
    if (error instanceof ThemeFault) throw refuse("theme_refused", `${error.field}: ${error.reason}`);
    throw error;
  }
  const { license } = theme.source ?? {};
  if (theme.source ? !license : !mine) {
    throw refuse("theme_source_unknown", "Say that you made this theme, or name its license.");
  }
  if (license && !THEME_LICENSES.includes(license)) throw refuse("theme_license", "This license does not let a theme be passed on.");
  // A scene that ships with Bridge is only a name.
  const picture = theme.picture && !theme.picture.id.startsWith("scene:") ? theme.picture.id : null;
  if (open && picture) throw refuse("theme_picture", "A theme with a picture of your own cannot go on the public list.");
  if (open && theme.css) throw refuse("theme_css", "A theme with CSS of your own cannot go on the public list.");
  const file: ThemeCard & Pick<ThemeFile, "syntax"> = JSON.parse(themeText({ ...theme, collection: undefined })) as ThemeFile;
  Reflect.deleteProperty(file, "id");
  const body = JSON.stringify(file);
  if (encoder.encode(body).length > MAX_THEME_BYTES) throw refuse("theme_too_large", "A listed theme is 192 KB or smaller.");
  const halves = { [file.appearance]: file.colors, ...file.variants };
  const { syntax, ...card } = file;
  const look = { light: halves.light, dark: halves.dark, canvas: file.canvas, accent: file.accent, code: syntax, picture: file.picture, css: file.css };
  return {
    hash: await sha256Hex(encoder.encode(body)),
    body,
    colors: await sha256Hex(encoder.encode(JSON.stringify(look))),
    name: file.name,
    light: halves.light ? 1 : 0,
    dark: halves.dark ? 1 : 0,
    card: JSON.stringify(card),
    picture,
  };
}

/** Text as a search compares it: small letters, one space between words. */
export const searchText = (text: string): string => text.normalize("NFKC").toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean).join(" ");

/** A name from each of its words on: "tokyo night storm", "night storm", "storm". */
export function phrasesOf(name: string): string[] {
  const words = searchText(name).split(" ").filter(Boolean).slice(0, MAX_PHRASES);
  return [...new Set(words.map((_, index) => words.slice(index).join(" ")))];
}
