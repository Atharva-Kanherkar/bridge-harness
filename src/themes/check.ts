// What a theme file may contain. The core decides what is stored
// (src-tauri/bridge-core/src/themes/check.rs); this copy explains a mistake
// before it gets there. The shared examples in testing/fixtures/themes/ hold
// the two together.
//
// A check never repairs. It answers with the theme it was given, less the
// top-level fields it does not know, or throws a ThemeFault naming the field.
import type { ThemeAppearance, ThemeCollection, ThemeFile, ThemePicture, ThemeSource, ThemeSyntax, ThemeTokenStyle, ThemeVariants } from "../protocol/generated/protocol";
import { cssFault } from "./css";
import { RESERVED_THEME_IDS, THEME_COLOR_ROLES } from "./roles";

type Fields = Record<string, unknown>;

export const THEME_VERSION = 1;
export const THEME_LIMITS = {
  maxFileBytes: 256 * 1024,
  maxNameLength: 48,
  maxIdLength: 48,
  maxCollectionIdLength: 128,
  maxSyntaxTokens: 256,
  maxSyntaxTokenLength: 64,
  maxPublisherLength: 100,
  maxLicenseLength: 100,
  maxCopyrightLength: 1000,
  maxUrlLength: 2048,
  maxDepth: 64,
  maxSceneLength: 32,
  maxBlur: 40,
} as const;

const ROLES: ReadonlySet<string> = new Set(THEME_COLOR_ROLES);
const ID = /^[a-z0-9][a-z0-9-]*$/;
const COLLECTION_ID = /^[A-Za-z0-9][A-Za-z0-9.:-]*$/;
const TOKEN = /^[a-z][a-z0-9._-]*$/;
const COLOR = /^#(?:[0-9a-f]{6}|[0-9a-f]{8})$/;
/** A scene that ships with Bridge or a picture stored beside the notes: never an address, so a theme from somebody else cannot make Bridge load one. */
const PICTURE = /^(?:scene:[a-z0-9-]{1,32}|assets\/[0-9a-f]{16}\.(?:jpg|png|webp))$/;
/** `https`, a plain host, and a path of characters that need no escaping. */
const URL_TEXT = /^https:\/\/[A-Za-z0-9][A-Za-z0-9.-]*(?:\/[!#-;=?-[\]_a-z~]*)?$/;
/** Characters that hide, or that make text read in another order than it is
 *  written: a name like that can pass for another one. */
const DECEPTIVE = /[\p{Cc}\u00ad\u061c\u200b\u200e\u200f\u2028-\u202e\u2060-\u206f\ufeff]/u;
const LONE_SURROGATE = /\p{Cs}/u;

export class ThemeFault extends Error {
  constructor(
    /** Where, as a path: `variants.dark.canvas`. `file` is the file as a whole. */
    readonly field: string,
    readonly reason: string,
  ) {
    super(`This theme was not accepted. ${field}: ${reason}`);
    this.name = "ThemeFault";
  }
}

export function isFields(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Set as a field of its own, whatever its name: `__proto__` is data here. */
function own<T>(entries: Iterable<readonly [string, T]>): Record<string, T> {
  return Object.fromEntries(entries);
}

const get = (fields: Fields, name: string): unknown => (Object.hasOwn(fields, name) ? fields[name] : undefined);

/** The parsed JSON of a theme file, or a fault. JavaScript reads some files the
 *  core's parser refuses, so those are refused here as well. */
export function parseThemeText(text: string): unknown {
  if (new TextEncoder().encode(text).length > THEME_LIMITS.maxFileBytes) throw new ThemeFault("file", "a theme file is 256 KB or smaller");
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new ThemeFault("file", "this is not valid JSON");
  }
  refuseUnreadable(value, THEME_LIMITS.maxDepth);
  return value;
}

function refuseUnreadable(value: unknown, left: number): void {
  if (typeof value === "string" ? LONE_SURROGATE.test(value) : typeof value === "number" && !Number.isFinite(value)) {
    throw new ThemeFault("file", "this is not valid JSON");
  }
  if (typeof value !== "object" || value === null) return;
  if (left === 0) throw new ThemeFault("file", "this is nested too deeply for a theme");
  for (const [key, item] of Object.entries(value)) {
    refuseUnreadable(key, left);
    refuseUnreadable(item, left - 1);
  }
}

/** Check the text of a theme file. */
export function checkThemeText(text: string): ThemeFile {
  return checkTheme(parseThemeText(text));
}

/** Check a theme that is already parsed. */
export function checkTheme(value: unknown): ThemeFile {
  if (!isFields(value)) throw new ThemeFault("file", "a theme file holds one JSON object");
  if (get(value, "version") !== THEME_VERSION) throw new ThemeFault("version", "only version 1 theme files are supported");
  const id = get(value, "id");
  if (typeof id !== "string" || id.length > THEME_LIMITS.maxIdLength || !ID.test(id)) {
    throw new ThemeFault("id", "use 1 to 48 lowercase letters, numbers and hyphens, starting with a letter or number");
  }
  if (RESERVED_THEME_IDS.has(id)) throw new ThemeFault("id", "this id is taken by Bridge");
  const name = label(get(value, "name"), "name");
  const appearance = get(value, "appearance");
  if (appearance !== "light" && appearance !== "dark") throw new ThemeFault("appearance", "use light or dark");
  const theme: ThemeFile = { version: THEME_VERSION, id, name, appearance, colors: {} };
  for (const seed of ["canvas", "accent"] as const) {
    if (Object.hasOwn(value, seed)) theme[seed] = color(value[seed], seed);
  }
  theme.colors = colors(get(value, "colors"), "colors");
  if (Object.hasOwn(value, "variants")) theme.variants = variants(value.variants, appearance);
  if (Object.hasOwn(value, "collection")) theme.collection = collection(value.collection);
  if (Object.hasOwn(value, "syntax")) theme.syntax = checkSyntax(value.syntax);
  if (Object.hasOwn(value, "source")) theme.source = source(value.source);
  if (Object.hasOwn(value, "picture")) theme.picture = picture(value.picture);
  if (Object.hasOwn(value, "css")) theme.css = css(value.css);
  return theme;
}

/** One line of visible text of 1 to `max` characters with no space around it. */
function isLine(value: unknown, max: number): value is string {
  return typeof value === "string" && value !== "" && value.length <= max && value.trim() === value && !DECEPTIVE.test(value);
}

function label(value: unknown, field: string): string {
  if (!isLine(value, THEME_LIMITS.maxNameLength)) throw new ThemeFault(field, "use 1 to 48 visible characters, with no space at the start or end");
  return value;
}

function color(value: unknown, field: string): string {
  if (typeof value !== "string" || !COLOR.test(value)) throw new ThemeFault(field, "use # and 6 or 8 lowercase hex digits");
  return value;
}

function colors(value: unknown, field: string): Record<string, string> {
  if (!isFields(value)) throw new ThemeFault(field, "this must be an object of colors by role");
  const entries = Object.entries(value);
  if (entries.length === 0) throw new ThemeFault(field, "add at least one color");
  return own(
    entries.map(([role, item]) => {
      if (!ROLES.has(role)) throw new ThemeFault(`${field}.${role}`, "this is not a color role Bridge knows");
      return [role, color(item, `${field}.${role}`)] as const;
    }),
  );
}

function variants(value: unknown, appearance: ThemeAppearance): ThemeVariants {
  if (!isFields(value)) throw new ThemeFault("variants", "this must be an object");
  const other = appearance === "light" ? "dark" : "light";
  const result: ThemeVariants = {};
  for (const [name, half] of Object.entries(value)) {
    if (name !== other) throw new ThemeFault(`variants.${name}`, `this theme can only add ${other} colors here`);
    result[other] = colors(half, `variants.${other}`);
  }
  return result;
}

function collection(value: unknown): ThemeCollection {
  if (!isFields(value)) throw new ThemeFault("collection", "this must be an object with an id and a label");
  const id = get(value, "id");
  if (typeof id !== "string" || id.length > THEME_LIMITS.maxCollectionIdLength || !COLLECTION_ID.test(id)) {
    throw new ThemeFault("collection.id", "use 1 to 128 letters, numbers, dots, colons and hyphens");
  }
  return { id, label: label(get(value, "label"), "collection.label") };
}

function css(value: unknown): string {
  const fault = cssFault(value);
  if (fault) throw new ThemeFault("css", fault);
  return value as string;
}

/** Fields a later version adds are left out, as at the top of a file. */
function picture(value: unknown): ThemePicture {
  if (!isFields(value)) throw new ThemeFault("picture", "this must be an object");
  const id = get(value, "id");
  if (typeof id !== "string" || !PICTURE.test(id)) throw new ThemeFault("picture.id", "use a scene of Bridge or a picture saved in Bridge");
  const number = (field: string, max: number): number => {
    const item = get(value, field);
    if (typeof item !== "number" || !Number.isInteger(item) || item < 0 || item > max) throw new ThemeFault(`picture.${field}`, `use a whole number from 0 to ${max}`);
    // -0 is 0 here as it is in the core.
    return Math.abs(item);
  };
  return { id, dim: number("dim", 100), blur: number("blur", THEME_LIMITS.maxBlur), solid: number("solid", 100), x: number("x", 100), y: number("y", 100) };
}

export function checkSyntax(value: unknown): ThemeSyntax {
  if (!isFields(value)) throw new ThemeFault("syntax", "this must be an object");
  const result: ThemeSyntax = {};
  for (const [half, styles] of Object.entries(value)) {
    if (half !== "light" && half !== "dark") throw new ThemeFault(`syntax.${half}`, "use light or dark");
    result[half] = tokens(styles, `syntax.${half}`);
  }
  return result;
}

export const isSyntaxToken = (name: string): boolean => name.length <= THEME_LIMITS.maxSyntaxTokenLength && TOKEN.test(name);

function tokens(value: unknown, field: string): Record<string, ThemeTokenStyle> {
  if (!isFields(value)) throw new ThemeFault(field, "this must be an object of styles by token");
  const entries = Object.entries(value);
  if (entries.length > THEME_LIMITS.maxSyntaxTokens) throw new ThemeFault(field, "use 256 token types or fewer");
  return own(
    entries.map(([name, style]) => {
      if (!isSyntaxToken(name)) throw new ThemeFault(`${field}.${name}`, "token types are up to 64 lowercase letters, numbers, dots, underscores and hyphens");
      return [name, tokenStyle(style, `${field}.${name}`)] as const;
    }),
  );
}

function tokenStyle(value: unknown, field: string): ThemeTokenStyle {
  if (!isFields(value)) throw new ThemeFault(field, "this must be an object");
  const style: ThemeTokenStyle = {};
  for (const [key, item] of Object.entries(value)) {
    const at = `${field}.${key}`;
    if (key === "color") style.color = color(item, at);
    else if (key === "font_style") {
      if (item !== "italic" && item !== "normal") throw new ThemeFault(at, "use italic or normal");
      style.font_style = item;
    } else if (key === "font_weight") {
      if (item !== 400 && item !== 700) throw new ThemeFault(at, "use 400 or 700");
      style.font_weight = item;
    } else throw new ThemeFault(at, "a token has a color, a font_style and a font_weight");
  }
  return style;
}

function source(value: unknown): ThemeSource {
  if (!isFields(value)) throw new ThemeFault("source", "this must be an object");
  const result: ThemeSource = {};
  for (const [key, item] of Object.entries(value)) {
    const at = `source.${key}`;
    if (typeof item !== "string") throw new ThemeFault(at, "this must be text");
    if (key === "publisher" || key === "license") {
      if (!isLine(item, key === "publisher" ? THEME_LIMITS.maxPublisherLength : THEME_LIMITS.maxLicenseLength)) throw new ThemeFault(at, "use 1 to 100 visible characters");
      result[key] = item;
    } else if (key === "copyright") {
      if (item.length > THEME_LIMITS.maxCopyrightLength || item.trim() === "" || DECEPTIVE.test(item.replaceAll("\n", ""))) throw new ThemeFault(at, "use 1 to 1000 visible characters");
      result.copyright = item;
    } else if (key === "url") {
      if (item.length > THEME_LIMITS.maxUrlLength || !URL_TEXT.test(item)) throw new ThemeFault(at, "use a plain https link");
      result.url = item;
    } else throw new ThemeFault(at, "a source has a publisher, a license, a copyright and a url");
  }
  return result;
}
