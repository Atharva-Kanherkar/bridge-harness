// What of a theme's CSS goes on the page, whoever wrote it. A theme comes from
// a friend, a team or a file, so its CSS restyles the chat and the sidebar and
// does nothing else: it moves, hides and covers nothing, and never reaches a
// card that asks for something, a dialog or Settings. The browser reads the
// text, and what goes on the page is written anew from what it understood.
import { cssFault } from "./css";

/** Where a theme's CSS reaches, and what is left alone inside. T3 Code's names, so its themes fit. */
export const CSS_ROOTS = ['[data-workspace-area="conversation"]', "[data-chat-header]", '[data-slot="sidebar"]'];
export const CSS_STOPS = ["[data-own-look]", "[role=dialog]", "[role=alertdialog]", "[role=menu]", "[role=listbox]"];
const within = (parts: readonly string[]) => parts.flatMap(part => [part, `${part} *`]).join(", ");
/** Added to every selector. It weighs nothing, so the theme's own order holds. */
const REACH = `:where(:is(${within(CSS_ROOTS)}):not(${within(CSS_STOPS)}))`;

/** No padding, border, corner, shadow or blur is larger, and no transition longer: enough for a look, and too little to cover or push away what is beside it. */
const MOST_PX = 32;
const MOST_SECONDS = 1;
/** With [`REACH`] at each one, more would be megabytes. */
const MOST_SELECTORS = 2_000;

/** A look, and nothing that hides, covers or moves what is there. */
const SIDE = "(?:-(?:top|right|bottom|left|block|inline|block-start|block-end|inline-start|inline-end))?";
const LOOKS = [
  /^color$/, /^background(?:-|$)/, new RegExp(`^border${SIDE}(?:-(?:color|style|width))?$`), /^border-(?:[a-z]+-[a-z]+-)?radius$/, /^outline(?:-(?:color|style|width))?$/, /^(?:box|text)-shadow$/, /^text-decoration-(?:color|style)$/, /^(?:-webkit-)?backdrop-filter$/,
  /^font-(?:family|weight|style|feature-settings|variant.*|variation-settings|kerning)$/, /^letter-spacing$/, /^padding(?:-|$)/, /^(?:row-|column-)?gap$/, /^(?:accent|caret|scrollbar)-color$/, /^(?:fill|stroke)$/, /^transition(?:-|$)/,
];
/** Looks that take no room, so any size in them is fine. */
const ANY_SIZE = /^(?:background|font)|(?:^|-)color$|^(?:fill|stroke)$/;
const COLORS = ["rgb", "rgba", "hsl", "hsla", "hwb", "lab", "lch", "oklab", "oklch", "color", "color-mix", "light-dark"];
/** What may stand in a value whose sizes are held back. Arithmetic could undo that. */
const PLAIN = new Set([...COLORS, "var", "blur", "brightness", "contrast", "drop-shadow", "grayscale", "hue-rotate", "invert", "opacity", "saturate", "sepia", "cubic-bezier", "linear", "steps"]);

/** One word for the parts of a shorthand. */
const FAMILY = /^(animation|margin|mask|inset|overflow|flex|grid|border-image|text-decoration)-.+$/;
/** While one of these waits for a variable, the browser has no values for its parts. */
const SHORTHANDS = ["background", "border", "border-top", "border-right", "border-bottom", "border-left", "border-block", "border-inline", "border-color", "border-style", "border-width", "border-radius", "outline", "padding", "padding-block", "padding-inline", "gap", "transition"];
/** What a shorthand sets the parts to that nobody wrote. */
const PARTS = /^(?:font|line-height)/;
const RESET = /^(?:none|initial|auto|normal|stretch|0(?:s|px)?|1|100%)$/;
const GROUP = /^@(?:media|supports|container|layer)\b[^{"'\\]*\{/i;

/** The one variable a theme can only read: where its picture is. */
const PICTURE = "--theme-background-image";
/** A theme's variables under names Bridge does not have, as written and with their sizes held back. */
const OWN = "--theme-own-";
const SMALL = "--theme-small-";

const STRING = String.raw`"(?:\\[^]|[^"\\])*"|'(?:\\[^]|[^'\\])*'`;
const COMMENTS = new RegExp(String.raw`(${STRING})|/\*[^]*?(?:\*/|$)`, "g");
const TOKENS = new RegExp(String.raw`${STRING}|([\w-]*)\(|[)\[\]{}]|--(?:\\[^]|[^\s,()\\])+|#[\w-]+|([+-]?(?:\d*\.)?\d+(?:e[+-]?\d+)?)(%|[a-z]+)?|[a-z_-][\w-]*|[^]`, "gi");
const PAIRS: Readonly<Record<string, string>> = { ")": "(", "]": "[", "}": "{" };

export interface WearableCss {
  text: string;
  /** Names of what Bridge left out, each once: `position`, `@keyframes`. */
  leftOut: string[];
}

function heldBack(size: string, unit: string): string {
  const value = Number(size);
  if (/^m?s$/i.test(unit)) return value / (unit.length === 2 ? 1000 : 1) > MOST_SECONDS ? `${MOST_SECONDS}s` : size + unit;
  if (/^(?:deg|grad|rad|turn)$/i.test(unit)) return size + unit;
  if (/^px$/i.test(unit)) return `${Math.max(-MOST_PX, Math.min(MOST_PX, value))}px`;
  return value < 0 ? `max(${size}${unit}, -${MOST_PX}px)` : `min(${size}${unit}, ${MOST_PX}px)`;
}

/** Each selector of a list on its own, as far as its first pseudo-element, and the rest. */
function selectorsOf(list: string): { before: string; after: string }[] {
  const found = [{ before: "", after: "" }];
  let depth = 0;
  for (const [part] of list.matchAll(new RegExp(String.raw`${STRING}|\\[^]|::|[^]`, "g"))) {
    if (/^[([]$/.test(part)) depth += 1;
    if (/^[)\]]$/.test(part)) depth -= 1;
    const last = found[found.length - 1];
    if (depth === 0 && part === ",") found.push({ before: "", after: "" });
    else if (last.after || (depth === 0 && part === "::")) last.after += part;
    else last.before += part;
  }
  return found.map(({ before, after }) => ({ before: after ? before.trimStart() : before.trim(), after: after.trimEnd() }));
}

/** `valueOf`: what a variable of Bridge's holds, or nothing. A theme sets those by its colors and not here. */
export function wearableCss(css: string, valueOf: (variable: string) => string): WearableCss {
  if (cssFault(css)) return { text: "", leftOut: ["all of it"] };
  // A document nobody sees: nothing in it is drawn or loaded.
  const page = document.implementation.createHTMLDocument("");
  const style = page.head.appendChild(page.createElement("style"));
  style.textContent = css;
  if (!style.sheet) return { text: "", leftOut: ["all of it"] };

  const leftOut = new Set<string>();
  const isBridges = (name: string) => name === PICTURE || valueOf(name) !== "";
  const own = new Set<string>();
  let selectors = 0;

  /**
   * `value` with the theme's variables under their new names, and with `small`
   * its sizes held back. Null when it does not stand on its own or, with
   * `small`, when its size cannot be told.
   */
  const rewrite = (value: string, small: boolean): string | null => {
    const open: string[] = [];
    let whole = true;
    const text = value.replace(COMMENTS, (_, string?: string) => string ?? " ").replace(TOKENS, (token: string, call?: string, size?: string, unit?: string) => {
      if (token.endsWith("(")) {
        const name = (call ?? "").toLowerCase();
        if (small && !PLAIN.has(name)) whole = false;
        open.push(`${name}(`);
      } else if (token === "[" || token === "{") open.push(token);
      else if (token in PAIRS) {
        if (!open.pop()?.endsWith(PAIRS[token])) whole = false;
      } else if (token === '"' || token === "'") whole = false;
      else if (token.startsWith("--") && open[open.length - 1] === "var(") {
        if (own.has(token)) return `${small ? SMALL : OWN}${token.slice(2)}`;
        // Of Bridge's variables only those that hold nothing large.
        if (small && (!valueOf(token) || rewrite(valueOf(token), true) !== valueOf(token).trim())) whole = false;
      } else if (small && size && unit) {
        // A share of a color, and not of the room there is.
        if (unit === "%" && open.some(each => each !== "var(")) return token;
        return heldBack(size, unit);
      }
      return token;
    });
    return whole && !open.length ? text.trim() : null;
  };

  /** The variables a block sets, and its looks. */
  const read = (block: CSSStyleDeclaration): [variables: string, looks: string] => {
    let variables = "";
    let looks = "";
    const waiting = new Set<string>();
    for (const part of Array.from(block)) {
      let name = part;
      let value = block.getPropertyValue(part);
      if (name.startsWith("--")) {
        const text = own.has(name) ? rewrite(value, false) : null;
        if (text === null) { leftOut.add(name); continue; }
        const small = rewrite(value, true);
        variables += `${OWN}${name.slice(2)}: ${text};${small === null ? "" : ` ${SMALL}${name.slice(2)}: ${small};`} `;
        continue;
      }
      if (!value) {
        const whole = SHORTHANDS.find(each => (each === "gap" ? part.endsWith("gap") : part.startsWith(each.split("-")[0])) && block.getPropertyValue(each));
        if (whole && waiting.has(whole)) continue;
        if (whole) {
          waiting.add(whole);
          name = whole;
          value = block.getPropertyValue(whole);
        }
      }
      const look = LOOKS.some(each => each.test(name));
      const text = look && value ? rewrite(value, !ANY_SIZE.test(name)) : null;
      if (text) looks += `${name}: ${text}; `;
      else if (!RESET.test(value) || !(FAMILY.test(name) || PARTS.test(name))) leftOut.add(name.replace(FAMILY, "$1"));
    }
    return [variables, looks];
  };

  // A comment could hide where the rule starts.
  const isGroup = (rule: CSSRule) => "cssRules" in rule && GROUP.test(rule.cssText) && !rule.cssText.slice(0, rule.cssText.indexOf("{")).includes("/*");
  const walk = (rules: CSSRuleList): [variables: string, looks: string] => {
    let variables = "";
    let looks = "";
    for (const rule of Array.from(rules) as (CSSRule & Partial<CSSStyleRule & CSSGroupingRule>)[]) {
      const { cssText, selectorText, cssRules } = rule;
      if (cssText.startsWith("@")) {
        if (!isGroup(rule)) { leftOut.add(/^@[\w-]+/.exec(cssText)?.[0] ?? "a rule"); continue; }
        const start = cssText.slice(0, cssText.indexOf("{") + 1);
        const [set, look] = walk(cssRules!);
        if (set) variables += `${start} ${set}}\n`;
        if (look) looks += `${start} ${look}}\n`;
        continue;
      }
      if (!rule.style || selectorText?.includes("/*")) { leftOut.add("a rule"); continue; }
      // Without a selector these stand after a rule inside another one, and are for that one.
      const list = selectorText === undefined ? "&" : selectorText;
      const each = selectorsOf(list);
      selectors += each.length;
      if (selectors > MOST_SELECTORS) { leftOut.add(`everything after ${MOST_SELECTORS.toLocaleString("en")} selectors`); continue; }
      const [set, look] = read(rule.style);
      if (set) variables += `${list} { ${set}}\n`;
      if (look) looks += `${each.map(({ before, after }) => `${before}${REACH}${after}`).join(", ")} { ${look}}\n`;
      if (!cssRules?.length) continue;
      // What is inside is for the rule as it was written, which may stand for something around the chat, such as `.dark`.
      const [innerSet, innerLook] = walk(cssRules);
      if (innerSet) variables += `${list} { ${innerSet}}\n`;
      if (innerLook) looks += `${list} { ${innerLook}}\n`;
    }
    return [variables, looks];
  };

  const collect = (rules: CSSRuleList) => {
    for (const rule of Array.from(rules) as (CSSRule & Partial<CSSStyleRule>)[]) {
      if (rule.cssText.startsWith("@") && !isGroup(rule)) continue;
      for (const name of Array.from(rule.style ?? [])) if (name.startsWith("--") && !isBridges(name)) own.add(name);
      if (rule.cssRules) collect(rule.cssRules);
    }
  };
  collect(style.sheet.cssRules);
  const [variables, looks] = walk(style.sheet.cssRules);
  return { text: looks && variables + looks, leftOut: [...leftOut].sort() };
}

/** [`wearableCss`] for this window. */
export function cssOnPage(css: string): WearableCss {
  const root = getComputedStyle(document.documentElement);
  return wearableCss(css, name => root.getPropertyValue(name).trim());
}
