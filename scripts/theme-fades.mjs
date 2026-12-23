// Bridge fades one ink to many strengths (`text-foreground/65`) and tints
// surfaces with washes (`bg-accent`, `bg-destructive/10`). A theme has to be
// able to strengthen the first and weaken the second, so the built CSS names
// each strength: `65%` becomes `var(--ink-foreground-65, 65%)`. With no theme
// the names are unset and every color computes to what it was.
//
//   node scripts/theme-fades.mjs            check src/themes/fades.json
//   node scripts/theme-fades.mjs --update   write it from the code
//
// vite.config.ts runs `nameFades` on every stylesheet; src/themes/readable.ts
// reads fades.json and decides the values.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SURFACES = new Set(["background", "card", "popover", "menu", "muted", "secondary", "selection", "input", "code", "bubble", "composer", "sidebar", "sidebar-accent"]);
/** Strong tints under text: search hits, word diffs, comment anchors. */
const TINTS = new Set(["ring", "success", "warning", "info", "destructive", "merged", "syn-addition", "syn-deletion", "syn-string"]);
/** Element opacities that dim words. Weaker ones mark something turned off or stale, and `disabled:` is its own class. */
const DIMS = [55, 60, 64, 70, 75, 80];

/** What `color` at `percent` is for: an ink, a wash under text, a filled button's hover, or decoration. */
export function fadeKind(property, color, percent) {
  const surface = SURFACES.has(color);
  if (property !== "background" && (surface || color === "accent" || color === "border")) return null; // a shape, not a word
  if (property === "color") return percent === 10 && color === "foreground" ? null : "ink"; // 10% is the track of a ring drawn in currentColor
  if (property === "fill") return percent >= 50 ? "ink" : null;
  if (color === "accent" || color === "code-highlight" || color === "scrim" || color === "border") return null;
  if (surface) return "wash";
  if (percent >= 80) return "fill";
  return percent <= (TINTS.has(color) ? 34 : 20) ? "wash" : null;
}

const PROPERTY = { text: "color", fill: "fill", bg: "background" };
const MIX = /(?<![-\w])(color|fill|background(?:-color)?)(\s*:\s*color-mix\(\s*in \w+\s*,\s*var\(--(?:color-)?([a-z][a-z0-9-]*)\)\s+)(\d+(?:\.\d+)?)%(\s*,\s*transparent\s*\))/g;
const DIM = /(\.opacity-(\d+)\s*\{\s*opacity\s*:\s*)(\d*\.?\d+%?)(\s*;?\s*\})/g;

/** The same CSS, with every fade named. */
export function nameFades(css) {
  return css
    .replace(MIX, (whole, property, middle, color, percent, end) => {
      const kind = fadeKind(property.replace("-color", ""), color, Number(percent));
      return kind ? `${property}${middle}var(--${kind}-${color}-${percent}, ${percent}%)${end}` : whole;
    })
    .replace(DIM, (whole, start, percent, value, end) => (DIMS.includes(Number(percent)) ? `${start}var(--dim-${percent}, ${value})${end}` : whole));
}

function* sources(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) yield* sources(path);
    else if (/\.(?:tsx?|css)$/.test(entry.name) && !/\.test\./.test(entry.name)) yield readFileSync(path, "utf8");
  }
}

/** Every fade in the code: `{ ink: { foreground: [50, …] }, wash: …, fill: …, dim: […] }`. */
export function scanFades(root) {
  const css = readFileSync(join(root, "index.css"), "utf8");
  const colors = new Set([...css.matchAll(/^\s+--([a-z][a-z0-9-]*):/gm)].map(match => match[1]));
  const found = { ink: {}, wash: {}, fill: {} };
  const dims = new Set();
  const add = (property, color, percent) => {
    const kind = colors.has(color) ? fadeKind(property, color, percent) : null;
    if (kind) (found[kind][color] ??= new Set()).add(percent);
  };
  for (const text of sources(root)) {
    for (const [, prefix, color, percent] of text.matchAll(/(?<![-\w])(text|fill|bg)-([a-z][a-z0-9-]*)\/(\d+(?:\.\d+)?)(?![\w.])/g)) add(PROPERTY[prefix], color, Number(percent));
    for (const [, property, , color, percent] of text.matchAll(MIX)) add(property.replace("-color", ""), color, Number(percent));
    for (const [, percent] of text.matchAll(/(?<![-\w:])opacity-(\d+)\b/g)) if (DIMS.includes(Number(percent))) dims.add(Number(percent));
  }
  const sorted = map => Object.fromEntries(Object.entries(map).sort(([a], [b]) => (a < b ? -1 : 1)).map(([color, percents]) => [color, [...percents].sort((a, b) => a - b)]));
  return { ink: sorted(found.ink), wash: sorted(found.wash), fill: sorted(found.fill), dim: [...dims].sort((a, b) => a - b) };
}

/** Vite: runs after Tailwind has written the utilities. */
export function themeFades() {
  return {
    name: "bridge-theme-fades",
    transform(code, id) {
      return /\.css(?:$|\?)/.test(id) ? { code: nameFades(code), map: null } : null;
    },
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..", "src");
  const file = join(root, "themes", "fades.json");
  const now = `${JSON.stringify(scanFades(root))}\n`.replace(/("(?:ink|wash|fill|dim)":)/g, "\n  $1").replace(/\}\n$|\]\}\n$/, end => end.replace("}\n", "\n}\n"));
  if (process.argv.includes("--update")) writeFileSync(file, now);
  else if (readFileSync(file, "utf8") !== now) {
    console.error("src/themes/fades.json is out of date. Run: node scripts/theme-fades.mjs --update");
    process.exit(1);
  }
}
