// The CSS a theme file may have: text that loads nothing. The same check is in
// the core (src-tauri/bridge-core/src/themes/check.rs), and the cloud runs this
// one. Which part of it goes on the page is decided in wornCss.ts.

export const MAX_THEME_CSS_BYTES = 64 * 1024;

/** Whatever could name a file or an address. A backslash could spell one of them another way. */
const LOADS = ["@import", "url(", "src(", "image(", "image-set(", "cross-fade("] as const;
const SPELLED = /\\(?:[a-z0-9\n\r\f]|$)/i;

/** Why Bridge does not take this CSS, or null when it does. */
export function cssFault(css: unknown): string | null {
  if (typeof css !== "string" || !css) return "this must be text";
  if (new TextEncoder().encode(css).length > MAX_THEME_CSS_BYTES) return "use 64 KB of CSS or less";
  if (SPELLED.test(css)) return "a backslash can only stand before a sign such as : or /";
  const text = css.toLowerCase();
  const found = LOADS.find(each => text.includes(each));
  return found ? `CSS cannot load anything, so ${found.replace("(", "()")} is not allowed` : null;
}
