// A theme as the text of its file. One theme has one text: fields and colors
// are written in a fixed order, so the same theme always gives the same bytes
// and two copies can be compared.
import type { ThemeFile, ThemeSyntax } from "../protocol/generated/protocol";
import { THEME_COLOR_ROLES } from "./roles";

const inOrder = <T,>(names: readonly string[], fields: Readonly<Record<string, T>>): Record<string, T> =>
  Object.fromEntries(names.flatMap(name => (Object.hasOwn(fields, name) ? [[name, fields[name] as T]] : [])));

const inRoleOrder = (colors: Readonly<Record<string, string>>) => inOrder(THEME_COLOR_ROLES, colors);
const byName = <T extends object>(fields: T): T => inOrder(Object.keys(fields).sort(), fields as Record<string, unknown>) as T;

function syntaxText(syntax: ThemeSyntax): ThemeSyntax {
  return Object.fromEntries((["light", "dark"] as const).flatMap(half => {
    const styles = syntax[half];
    return styles ? [[half, Object.fromEntries(Object.entries(byName(styles)).map(([token, style]) => [token, byName(style)]))]] : [];
  }));
}

/** The file for a checked theme. Opening it again gives the same theme, and exporting that gives the same bytes. */
export function themeText(theme: ThemeFile | null): string {
  if (!theme) return "";
  const { version, id, name, appearance, canvas, accent, colors, variants, collection, syntax, source, picture, css } = theme;
  const file = {
    version, id, name, appearance, canvas, accent,
    colors: inRoleOrder(colors),
    variants: variants && inOrder(["light", "dark"], Object.fromEntries(Object.entries(variants).filter(([, half]) => half).map(([half, own]) => [half, inRoleOrder(own!)]))),
    collection: collection && { id: collection.id, label: collection.label },
    syntax: syntax && syntaxText(syntax),
    source: source && byName(source),
    picture: picture && { id: picture.id, dim: picture.dim, blur: picture.blur, solid: picture.solid, x: picture.x, y: picture.y },
    css,
  };
  return `${JSON.stringify(file, (_, value: unknown) => value ?? undefined, 2)}\n`;
}

/** `theme` as it goes out: without CSS that Bridge said stays on this Mac, until the person lets it go. */
export function goingOut(theme: ThemeFile, keepsCss: boolean): ThemeFile {
  if (!keepsCss) return theme;
  const { css: _stays, ...rest } = theme;
  return rest;
}
