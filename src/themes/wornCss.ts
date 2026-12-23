// What of a theme's CSS goes on the page, whoever wrote it. A theme comes from
// a friend, a team or a file, so its CSS restyles the chat and the sidebar and
// does nothing else: it moves and hides nothing, and never reaches a card that
// asks for something, a dialog or Settings. It is made from what the browser
// itself understood of the text.
import { cssFault } from "./css";

/** Where a theme's CSS reaches, and what is left alone inside. T3 Code's names, so its themes fit. */
export const CSS_ROOTS = ':root [data-workspace-area="conversation"], :root [data-chat-header], :root [data-slot="sidebar"]';
export const CSS_STOPS = "[data-own-look], [role=dialog], [role=alertdialog], [role=menu], [role=listbox]";

/** A look, and nothing that hides, covers or moves what is there. */
const LOOKS = [
  /^color$/, /^background(?:-|$)/, /^border(?:-|$)/, /^outline-(?:color|style|width)$/, /^(?:box|text)-shadow$/, /^text-decoration(?:-|$)/, /^(?:-webkit-)?backdrop-filter$/,
  /^font-(?:family|weight|style|feature-settings|variant.*|variation-settings|kerning)$/, /^letter-spacing$/, /^padding(?:-|$)/, /^(?:row-|column-)?gap$/, /^(?:accent|caret|scrollbar)-color$/, /^(?:fill|stroke)$/, /^transition(?:-|$)/,
];
/** One word for the parts of a shorthand. */
const FAMILY = /^(animation|margin|mask|inset|overflow|flex|grid)-.+$/;
const GROUP = /^@(?:media|supports|container|layer)\b/i;

export interface WearableCss {
  text: string;
  /** Names of what Bridge left out, each once: `position`, `@keyframes`. */
  leftOut: string[];
}

/** `isTaken`: whether Bridge has a variable of this name, which a theme sets by its colors and not here. */
export function wearableCss(css: string, isTaken: (variable: string) => boolean): WearableCss {
  if (cssFault(css)) return { text: "", leftOut: ["all of it"] };
  // A document nobody sees: nothing in it is drawn or loaded.
  const page = document.implementation.createHTMLDocument("");
  const style = page.head.appendChild(page.createElement("style"));
  style.textContent = css;
  const leftOut = new Set<string>();
  const allowed = (name: string) => (name.startsWith("--") ? !isTaken(name) : LOOKS.some(look => look.test(name)));

  const clean = (rules: { cssRules: CSSRuleList; deleteRule(index: number): void }) => {
    for (let index = rules.cssRules.length - 1; index >= 0; index -= 1) {
      const rule = rules.cssRules[index] as CSSRule & Partial<CSSStyleRule & CSSGroupingRule>;
      const own = rule.style;
      if (own && rule.selectorText !== undefined) {
        for (const name of Array.from(own)) {
          if (allowed(name)) continue;
          leftOut.add(name.replace(FAMILY, "$1"));
          own.removeProperty(name);
        }
      } else if (!rule.cssRules || !GROUP.test(rule.cssText)) {
        leftOut.add(/^@[\w-]+/.exec(rule.cssText)?.[0] ?? "a rule");
        rules.deleteRule(index);
        continue;
      }
      if (rule.cssRules?.length && rule.deleteRule) clean({ cssRules: rule.cssRules, deleteRule: at => rule.deleteRule!(at) });
    }
  };
  const sheet = style.sheet;
  if (!sheet) return { text: "", leftOut: ["all of it"] };
  clean(sheet);
  const text = Array.from(sheet.cssRules, rule => rule.cssText).join("\n");
  return { text: text && `@scope (${CSS_ROOTS}) to (${CSS_STOPS}) {\n${text}\n}`, leftOut: [...leftOut].sort() };
}

/** [`wearableCss`] for this window. */
export function cssOnPage(css: string): WearableCss {
  const root = getComputedStyle(document.documentElement);
  return wearableCss(css, name => name !== "--theme-background-image" && root.getPropertyValue(name) !== "");
}
