// Opens a theme file made by T3 Code or by Bridge. Adapted from T3 Code,
// packages/shared/src/themeFile.ts at 39bff0816bc46d55cc957d49cfb7530c5088e094
// (MIT, see THIRD_PARTY_NOTICES.md).
//
// It accepts what T3 accepts, apart from names with hidden characters, and hands back what `checkTheme` accepts: any CSS
// color becomes hex, a missing id is made from the name, and CSS Bridge cannot
// take is left out. Unlike T3 it keeps only the colors the file names. The rest are filled in
// where the theme is drawn, so a saved theme stays what its author wrote.
import type { ThemeFile, ThemeTokenStyle } from "../protocol/generated/protocol";
import { checkSyntax, checkTheme, isFields, isSyntaxToken, parseThemeText, ThemeFault, THEME_LIMITS } from "./check";
import { themeColorToHex } from "./color";
import { cssFault } from "./css";

export interface OpenedTheme {
  theme: ThemeFile;
  /** Why the CSS of the file was left out. Say so on screen. */
  leftOutCss: string | null;
}

export function openThemeFile(text: string): OpenedTheme {
  const file = parseThemeText(text.replace(/^\ufeff/, ""));
  if (!isFields(file)) throw new ThemeFault("file", "a theme file holds one JSON object");
  const { css, ...rest } = file;
  const name = typeof file.name === "string" ? file.name.trim() : file.name;
  const variants = isFields(file.variants) ? Object.fromEntries(Object.entries(file.variants).map(([half, colors]) => [half, hexColors(colors, `variants.${half}`)])) : file.variants;
  const collection = isFields(file.collection) && typeof file.collection.label === "string" ? { ...file.collection, label: file.collection.label.trim() } : file.collection;
  const wrong = css === undefined || css === "" ? null : cssFault(css);
  const theme = checkTheme(
    present({
      ...rest,
      id: file.id === undefined && typeof name === "string" ? themeIdFromName(name) : file.id,
      name,
      canvas: file.canvas === undefined ? undefined : hexColor(file.canvas, "canvas"),
      accent: file.accent === undefined ? undefined : hexColor(file.accent, "accent"),
      colors: hexColors(file.colors, "colors"),
      variants,
      collection,
      syntax: readableSyntax(file.syntax),
      css: wrong || !css ? undefined : css,
    }),
  );
  return { theme, leftOutCss: wrong };
}

function present(fields: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
}

function hexColor(value: unknown, field: string): string {
  if (typeof value === "string" && /^#(?:[0-9a-f]{6}|[0-9a-f]{8})$/i.test(value)) return value.toLowerCase();
  const hex = typeof value === "string" ? themeColorToHex(value) : null;
  if (!hex) throw new ThemeFault(field, "use a CSS color such as oklch(0.62 0.2 280)");
  return hex;
}

function hexColors(value: unknown, field: string): unknown {
  if (!isFields(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([role, color]) => [role, hexColor(color, `${field}.${role}`)]));
}

/** Code colors never stop a file from opening: what cannot be read is dropped. */
function readableSyntax(value: unknown): unknown {
  if (!isFields(value)) return undefined;
  try {
    return checkSyntax(value);
  } catch {
    // Something in it cannot be read. Keep the rest.
  }
  const syntax: Record<string, Record<string, ThemeTokenStyle>> = {};
  for (const appearance of ["light", "dark"] as const) {
    const styles = value[appearance];
    if (!isFields(styles)) continue;
    const parsed = Object.entries(styles).flatMap(([token, style]) => {
      if (!isFields(style) || !isSyntaxToken(token)) return [];
      const { color, font_style, font_weight } = style;
      const readable: ThemeTokenStyle = {
        ...(typeof color === "string" && /^#[0-9a-f]{6}(?:[0-9a-f]{2})?$/i.test(color) ? { color: color.toLowerCase() } : {}),
        ...(font_style === "italic" || font_style === "normal" ? { font_style } : {}),
        ...(font_weight === 700 || font_weight === 400 ? { font_weight } : {}),
      };
      return Object.keys(readable).length > 0 ? [[token, readable] as const] : [];
    });
    if (parsed.length > 0) syntax[appearance] = Object.fromEntries(parsed);
  }
  return Object.keys(syntax).length > 0 ? syntax : undefined;
}

const NON_LATIN_LETTER_OR_NUMBER = /(?![\p{Script=Latin}0-9])[\p{L}\p{N}]/u;

/** The id T3 gives a theme of this name. */
export function themeIdFromName(name: string): string {
  const label = name.trim().normalize("NFC").toLowerCase();
  if (!label) return "custom-theme";
  const slug = label.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  if (slug && !NON_LATIN_LETTER_OR_NUMBER.test(label)) return slug.slice(0, THEME_LIMITS.maxIdLength);

  // The slug drops other scripts, so these names hash to stay apart. The slug's end survives the
  // length cut because numbered copies are told apart by it.
  let hash = 2_166_136_261;
  for (let index = 0; index < label.length; index += 1) {
    hash ^= label.charCodeAt(index);
    hash = Math.imul(hash, 16_777_619);
  }
  const hashed = `theme-${(hash >>> 0).toString(36)}`;
  const tail = slug.slice(hashed.length + 1 - THEME_LIMITS.maxIdLength).replace(/^-+/, "");
  return tail ? `${hashed}-${tail}` : hashed;
}
