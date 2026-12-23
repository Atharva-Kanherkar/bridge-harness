// Turns the color themes of a VS Code extension into Bridge themes. Follows
// T3 Code's packages/shared/src/vscodeThemeImport.ts and openVsxThemes.ts at
// 39bff0816bc46d55cc957d49cfb7530c5088e094 (MIT, see THIRD_PARTY_NOTICES.md).
// Two differences: light or dark comes from the background and not from the
// file's label, and every theme says who made it and under which license.
import type { OpenVsxPack, ThemeAppearance, ThemeFile, ThemeSource, ThemeTokenStyle } from "../protocol/generated/protocol";
import { checkTheme, isFields, parseThemeText, ThemeFault, THEME_LIMITS } from "./check";
import { parseThemeColor, themeColorToHex } from "./color";
import { readableThemeColorOn, themeFromTwoColors } from "./generate";
import { openThemeFile, themeIdFromName, type OpenedTheme } from "./open";
import palettes from "./palettes.json";
import { contrast, flatten, hexOf, luminance, rgbOf, type Rgb } from "./readable";
import { RESERVED_THEME_IDS, type ThemeColorRole } from "./roles";

type Colors = Readonly<Record<string, string>>;
type Rule = OpenVsxPack["themes"][number]["tokenColors"][number];

const DARK_BELOW = 0.179;
const TEXT = 4.5;
/** From here on a filled button is plainly there. */
const CLEAR = 2;
const BLACK: Rgb = [0, 0, 0];
const WHITE: Rgb = [255, 255, 255];

/** `value` as `#rrggbb` or `#rrggbbaa`. VS Code writes hex; some files leave out the `#`. */
function read(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  return /^(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(text) ? themeColorToHex(`#${text}`) : parseThemeColor(text) && themeColorToHex(text);
}

/** Token types here and the TextMate scopes that stand for them, tried in order. */
const SYNTAX_SCOPES: ReadonlyArray<readonly [string, ...string[]]> = [
  ["comment", "comment"],
  ["string", "string"],
  ["string.escape", "constant.character.escape"],
  ["string.regex", "string.regexp"],
  ["number", "constant.numeric"],
  ["boolean", "constant.language.boolean", "constant.language"],
  ["constant", "variable.other.constant", "constant"],
  ["keyword", "keyword.control", "keyword", "storage"],
  ["keyword.declaration", "storage.type", "storage"],
  ["keyword.import", "keyword.control.import"],
  ["operator", "keyword.operator"],
  ["function", "entity.name.function", "support.function"],
  ["type", "entity.name.type", "entity.name.class", "support.type"],
  ["variable", "variable.other.readwrite", "variable"],
  ["variable.parameter", "variable.parameter"],
  ["variable.special", "variable.language"],
  ["property", "variable.other.property", "support.type.property-name"],
  ["punctuation", "punctuation"],
  ["tag", "entity.name.tag"],
  ["attribute", "entity.other.attribute-name"],
  ["namespace", "entity.name.namespace"],
  ["title", "markup.heading"],
  ["emphasis", "markup.italic"],
  ["emphasis.strong", "markup.bold"],
  ["link_uri", "markup.underline.link"],
  ["text.literal", "markup.inline.raw"],
  ["diff.plus", "markup.inserted"],
  ["diff.minus", "markup.deleted"],
];

function syntaxOf(rules: readonly Rule[], canvas: Rgb, foreground: string | null): Record<string, ThemeTokenStyle> | undefined {
  // A selector that names what is around a token cannot match here: only the token itself is known.
  const selected = rules.filter(isFields).map(({ scope, settings }) => ({
    settings: isFields(settings) ? settings : {},
    selectors: (typeof scope === "string" ? scope.split(",") : [scope].flat())
      .filter(each => typeof each === "string")
      .map(each => each.trim())
      .filter(each => /^\w[\w.-]*$/.test(each)),
  }));
  // As in TextMate: the longest selector that matches wins, then the later rule.
  const lookup = (scope: string, key: "foreground" | "fontStyle") => {
    let value: unknown;
    let depth = 0;
    for (const { selectors, settings } of selected) {
      if (settings[key] === undefined) continue;
      for (const selector of selectors) {
        const own = selector.split(".").length;
        if ((scope !== selector && !scope.startsWith(`${selector}.`)) || own < depth) continue;
        depth = own;
        value = settings[key];
      }
    }
    return value;
  };
  const syntax: Record<string, ThemeTokenStyle> = {};
  for (const [token, ...scopes] of SYNTAX_SCOPES) {
    for (const scope of scopes) {
      const color = read(lookup(scope, "foreground"));
      const font = lookup(scope, "fontStyle");
      const styles = typeof font === "string" ? font.split(/\s+/) : [];
      const style: ThemeTokenStyle = {
        ...(color ? { color: hexOf(flatten(color, canvas)) } : {}),
        ...(font === "" ? { font_style: "normal", font_weight: 400 } : {}),
        ...(styles.includes("italic") ? { font_style: "italic" } : {}),
        ...(styles.includes("bold") ? { font_weight: 700 } : {}),
      };
      if (Object.keys(style).length === 0) continue;
      syntax[token] = style;
      break;
    }
  }
  if (Object.keys(syntax).length === 0) return undefined;
  // Code without a scope takes the editor's text color, as it does in VS Code.
  return foreground ? { ...syntax, foreground: { color: foreground } } : syntax;
}

/** What VS Code itself draws under a theme that names no background or text. */
const VS_CODE: Readonly<Record<string, Colors>> = {
  vs: { "editor.background": "#ffffff", foreground: "#333333" },
  "vs-dark": { "editor.background": "#1e1e1e", foreground: "#bbbbbb" },
  "hc-black": { "editor.background": "#000000", foreground: "#ffffff" },
  "hc-light": { "editor.background": "#ffffff", foreground: "#292929" },
};

const standsApart = (a: string, b: string) => contrast(rgbOf(a), rgbOf(b)) >= 1.1;

/** One VS Code theme's colors in Bridge's roles, or `null` when it names no background. */
export function fromVsCode(colors: Colors, rules: readonly Rule[]): Pick<ThemeFile, "appearance" | "colors" | "syntax"> | null {
  /** The first of `keys` that is a color, laid over `base`: our roles are opaque. */
  const pick = (base: Rgb, ...keys: string[]): string | null => {
    for (const key of keys) {
      const color = read(colors[key]);
      if (color) return hexOf(flatten(color, base));
    }
    return null;
  };
  const background = read(colors["editor.background"]) ?? read(colors["editorPane.background"]);
  if (!background) return null;
  const canvasHex = background.slice(0, 7);
  const canvas = rgbOf(canvasHex);
  const appearance: ThemeAppearance = luminance(canvas) < DARK_BELOW ? "dark" : "light";
  const own = (...keys: string[]) => pick(canvas, ...keys);

  const raised = own("editorWidget.background", "dropdown.background");
  const visible = (color: string | null): color is string => !!color && standsApart(color, canvasHex) && (raised === null || standsApart(color, raised));
  const { ring } = palettes.bridge[appearance];
  const accents = ["focusBorder", "button.background", "textLink.foreground", "activityBarBadge.background", "progressBar.background", "badge.background"].map(key => own(key));
  const accent =
    // T3 takes the first that is visible at all. Nord's is a gray hardly lighter than its background, and its blue comes second.
    accents.find(color => visible(color) && contrast(rgbOf(color), canvas) >= CLEAR) ??
    accents.find(visible) ??
    [ring, "#ffffff", "#000000"].find(visible) ??
    ring;

  const derived = themeFromTwoColors(appearance, canvasHex, hexOf(flatten(`${accent}33`, canvas)));
  const sidebar = own("sideBar.background", "activityBar.background") ?? derived.sidebar;
  const inSidebar = (...keys: string[]) => pick(rgbOf(sidebar), ...keys);
  const terminal = own("terminal.background", "panel.background") ?? derived.terminalBackground;
  const inTerminal = (...keys: string[]) => pick(rgbOf(terminal), ...keys);

  const readableOn = (surface: string, fallback: string, ...keys: string[]): string => {
    const ground = rgbOf(surface);
    const inks = [pick(ground, ...keys), fallback];
    return inks.find(ink => ink !== null && contrast(rgbOf(ink), ground) >= TEXT) ?? (luminance(ground) < DARK_BELOW ? "#ffffff" : "#000000");
  };
  // Lightened or darkened in its own hue, so an error still looks like one. A
  // color that cannot be told from the background has no hue to keep.
  const status = (fallback: string, ...keys: string[]): string => {
    const color = own(...keys);
    return readableThemeColorOn(color && standsApart(color, canvasHex) ? color : fallback, canvasHex, TEXT);
  };

  const surfaceRaised = raised ?? derived.surfaceRaised;
  const button = own("button.background");
  const action = button && standsApart(button, canvasHex) && standsApart(button, surfaceRaised) ? button : accent;
  const actionInk = readableOn(action, derived.messageActionForeground, "button.foreground");
  const readsOnAction = (color: string) => contrast(rgbOf(actionInk), rgbOf(color)) >= TEXT;
  const hover = action === button ? own("button.hoverBackground") : null;
  // Away from the label only makes it clearer. The other way is for a black or
  // white button, which has no room left on that side.
  const shades = luminance(rgbOf(actionInk)) > luminance(rgbOf(action)) ? [BLACK, WHITE] : [WHITE, BLACK];
  const actionHover =
    hover && standsApart(hover, canvasHex) && standsApart(hover, surfaceRaised) && readsOnAction(hover)
      ? hover
      : (shades.map(shade => hexOf(flatten(`${hexOf(shade)}1f`, rgbOf(action)))).find(color => color !== action && readsOnAction(color)) ?? action);

  const isInput = (color: string | null): color is string => !!color && standsApart(color, canvasHex) && standsApart(color, action);
  const input = [own("input.background"), own("input.border"), derived.input, derived.surfaceRaised, "#000000", "#ffffff"].find(isInput) ?? "#808080";
  const match = own("editor.findMatchHighlightBackground") ?? derived.searchMatchBackground;
  const activeMatch = own("editor.findMatchBackground") ?? derived.searchMatchActiveBackground;

  const found: Partial<Record<ThemeColorRole, string>> = {
    canvas: canvasHex,
    text: readableOn(canvasHex, derived.text, "editor.foreground", "foreground"),
    textMuted: readableOn(canvasHex, derived.textMuted, "descriptionForeground", "disabledForeground"),
    surface: own("editorWidget.background") ?? derived.surface,
    surfaceRaised,
    surfaceOverlay: own("menu.background", "quickInput.background", "dropdown.background") ?? derived.surfaceOverlay,
    border: own("panel.border", "editorGroup.border", "contrastBorder") ?? derived.border,
    input,
    placeholder: readableOn(surfaceRaised, derived.placeholder, "input.placeholderForeground"),
    error: status(derived.error, "editorError.foreground", "errorForeground"),
    warning: status(derived.warning, "editorWarning.foreground"),
    accent,
    focus: accent,
    accentForeground: readableOn(accent, derived.accentForeground, "button.foreground"),
    messageAction: action,
    messageActionForeground: actionInk,
    messageActionHover: actionHover,
    accentSurface: own("list.activeSelectionBackground", "list.hoverBackground") ?? derived.accentSurface,
    codeBackground: own("textCodeBlock.background") ?? derived.codeBackground,
    searchMatchBackground: match,
    searchMatchForeground: readableOn(match, derived.searchMatchForeground, "editor.findMatchHighlightForeground", "editor.foreground", "foreground"),
    searchMatchActiveBackground: activeMatch,
    searchMatchActiveForeground: readableOn(activeMatch, derived.searchMatchActiveForeground, "editor.findMatchForeground", "editor.foreground", "foreground"),
    sidebar,
    sidebarForeground: readableOn(sidebar, derived.sidebarForeground, "sideBar.foreground"),
    sidebarBorder: inSidebar("sideBar.border") ?? derived.sidebarBorder,
    sidebarRowHover: inSidebar("list.hoverBackground") ?? derived.sidebarRowHover,
    sidebarRowActive: inSidebar("list.inactiveSelectionBackground", "list.hoverBackground") ?? derived.sidebarRowActive,
    sidebarRowSelected: inSidebar("list.activeSelectionBackground") ?? derived.sidebarRowSelected,
    terminalBackground: terminal,
    terminalForeground: readableOn(terminal, derived.terminalForeground, "terminal.foreground"),
    terminalCursor: inTerminal("terminalCursor.foreground", "editorCursor.foreground") ?? derived.terminalCursor,
    terminalSelection: inTerminal("terminal.selectionBackground", "editor.selectionBackground") ?? derived.terminalSelection,
    terminalScrollbar: inTerminal("scrollbarSlider.background") ?? derived.terminalScrollbar,
  };
  const syntax = syntaxOf(rules, canvas, own("editor.foreground", "foreground"));
  return { appearance, colors: { ...derived, ...found }, ...(syntax ? { syntax: { [appearance]: syntax } } : {}) };
}

/** "one-dark_pro" as "One Dark Pro". A name with spaces was already written for people. */
function spoken(name: string): string {
  const text = name.trim();
  if (/\s/.test(text) || !/[-_.]/.test(text)) return text;
  return text.split(/[-_.]+/).filter(Boolean).map(word => word.charAt(0).toUpperCase() + word.slice(1)).join(" ");
}

/** As much of `text` as a name may have, cut between characters. Empty when not even the first fits. */
function shortened(text: string, most: number = THEME_LIMITS.maxNameLength): string {
  let short = "";
  for (const { segment } of new Intl.Segmenter().segment(text)) {
    if (short.length + segment.length > most) break;
    short += segment;
  }
  return short.trim();
}

/** `names` with " 2", " 3" and so on where two give the same id: the picker and an exported file tell themes apart by it. */
function told(names: readonly string[]): string[] {
  const given = new Set(names.map(themeIdFromName));
  const used = new Set<string>();
  return names.map(name => {
    let own = name;
    for (let number = 2; used.has(themeIdFromName(own)) || (own !== name && given.has(themeIdFromName(own))); number += 1) {
      own = `${shortened(name, THEME_LIMITS.maxNameLength - ` ${number}`.length)} ${number}`;
    }
    used.add(themeIdFromName(own));
    return own;
  });
}

/** What two halves of one theme share: "Winter (Light)" and "Winter (Dark)" are both "Winter". */
function withoutMode(name: string): string {
  const rest = name.replace(/\b(?:light|dark)\b/gi, " ");
  if (rest === name) return name;
  return rest
    .replace(/\(\s*\)|\[\s*\]/g, " ")
    .replace(/([([])\s+/g, "$1")
    .replace(/\s+([)\]])/g, "$1")
    .replace(/\s+/g, " ")
    .replace(/^[\s\-–—:/|·•]+|[\s\-–—:/|·•]+$/g, "");
}

type Named = Pick<ThemeFile, "appearance" | "colors" | "syntax"> & { name: string; key: string };

/** A light and a dark theme that differ in name only by that become one theme with both. */
function paired(themes: readonly Named[]): Array<Omit<Named, "appearance"> & Pick<ThemeFile, "appearance" | "variants">> {
  const groups = new Map<string, Named[]>();
  for (const theme of themes) {
    const base = withoutMode(theme.name);
    if (base === theme.name || !/[\p{L}\p{N}]/u.test(base)) continue;
    const group = base.toLowerCase();
    groups.set(group, [...(groups.get(group) ?? []), theme]);
  }
  const halves = new Map<Named, Named>();
  for (const group of groups.values()) {
    if (group.length === 2 && group[0].appearance !== group[1].appearance) halves.set(group[0], group[1]);
  }
  const seconds = new Set(halves.values());
  return themes.filter(theme => !seconds.has(theme)).map(theme => {
    const other = halves.get(theme);
    if (!other) return theme;
    const [light, dark] = theme.appearance === "light" ? [theme, other] : [other, theme];
    return {
      name: withoutMode(theme.name),
      key: [light.key, dark.key].join(":"),
      appearance: "light",
      colors: light.colors,
      variants: { dark: dark.colors },
      ...(light.syntax || dark.syntax ? { syntax: { ...light.syntax, ...dark.syntax } } : {}),
    };
  });
}

/** FNV-1a with 64 bits: the same name gives the same id on every Mac. */
function hash(text: string): string {
  let value = 0xcbf29ce484222325n;
  for (const byte of new TextEncoder().encode(text)) value = BigInt.asUintN(64, (value ^ BigInt(byte)) * 0x100000001b3n);
  return value.toString(16).padStart(16, "0");
}

export const collectionOf = (extensionId: string): string => {
  const id = `open-vsx:${extensionId.toLowerCase()}`;
  return id.length <= THEME_LIMITS.maxCollectionIdLength && /^[a-z0-9.:-]+$/.test(id) ? id : `open-vsx:${hash(extensionId.toLowerCase())}`;
};

/**
 * The themes of a downloaded extension, ready to save together. The same
 * extension gives the same ids, so adding it twice is adding it once.
 */
export function themesOf({ extension, copyright, themes }: OpenVsxPack): ThemeFile[] {
  const files = new Map<string, number>();
  const named = themes.map(({ label, uiTheme, path, colors, tokenColors }): Named => {
    const theme = fromVsCode({ ...VS_CODE[uiTheme ?? ""], ...colors }, tokenColors);
    const name = shortened(spoken(label ?? extension.name)) || "Theme";
    if (!theme) throw new Error(`"${name}" in that extension names no background color, so there is nothing to make a theme from.`);
    const before = files.get(path) ?? 0;
    files.set(path, before + 1);
    return { ...theme, name, key: before === 0 ? path : `${path}\0${before}` };
  });
  const result = paired(named);
  const names = told(result.map(theme => theme.name));
  const source: ThemeSource = {
    publisher: shortened(extension.publisher, THEME_LIMITS.maxPublisherLength),
    license: extension.license,
    ...(copyright ? { copyright } : {}),
    url: extension.url,
  };
  const collection = { id: collectionOf(extension.id), label: shortened(extension.name) || shortened(extension.id) };
  return result.map(({ key, ...theme }, index) =>
    checkTheme({ version: 1, ...theme, id: `ovx-theme-${hash(`${extension.id.toLowerCase()}:${key}`)}`, name: names[index], collection, source }),
  );
}

const STRING_OR_COMMENT = /"(?:\\.|[^"\\])*"|\/\/[^\n]*|\/\*[\s\S]*?\*\//g;
const STRING_OR_LAST_COMMA = /"(?:\\.|[^"\\])*"|,(?=\s*[}\]])/g;
const keepStrings = (match: string) => (match.startsWith('"') ? match : "");

/** Opens a theme file from Bridge, from T3 Code or from VS Code, which may have comments in it. */
export function openAnyThemeFile(text: string): OpenedTheme {
  let file: unknown;
  try {
    file = JSON.parse(text.replace(/^\ufeff/, "").replace(STRING_OR_COMMENT, keepStrings).replace(STRING_OR_LAST_COMMA, keepStrings));
  } catch {
    file = null;
  }
  const isVsCode = isFields(file) && file.version !== 1 && (Array.isArray(file.tokenColors) || (isFields(file.colors) && Object.keys(file.colors).some(key => key.includes("."))));
  if (!isVsCode || !isFields(file)) return openThemeFile(text);
  // The same limits as for a theme file.
  parseThemeText(JSON.stringify(file));
  const theme = fromVsCode((isFields(file.colors) ? file.colors : {}) as Colors, Array.isArray(file.tokenColors) ? file.tokenColors : []);
  if (!theme) throw new ThemeFault("colors", 'this VS Code theme names no "editor.background", so there is nothing to make a theme from');
  const given = [file.displayName, file.name].find(name => typeof name === "string" && name.trim() !== "");
  const name = shortened(spoken(typeof given === "string" ? given : "")) || "VS Code theme";
  const id = themeIdFromName(name);
  return { theme: checkTheme({ version: 1, id: RESERVED_THEME_IDS.has(id) ? `${id}-vscode` : id, name, ...theme }), leftOutCss: false };
}
