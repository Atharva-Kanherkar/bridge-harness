// Asked once before anyone with the link can open a theme nobody is named for.
// Kept apart from the theme code, so Notes does not load that for one line.
import type { ThemeSource } from "../protocol/generated/protocol";

const QUESTION = "Did you make this theme, or may you share it?";
const BLOCK = /^```bridge-theme\n(.*)\n```$/m;

/** For a theme with this source. */
export const questionFor = (source: ThemeSource | null | undefined): string | undefined => (source?.publisher ? undefined : QUESTION);

/** The text of the theme on a page, or null when the page has none. */
export const themeBlockIn = (markdown: string): string | null => BLOCK.exec(markdown)?.[1] ?? null;

/** For the page of a theme. A page without one has no question. */
export function questionForPage(markdown: string): string | undefined {
  const block = themeBlockIn(markdown);
  if (block === null) return undefined;
  try {
    return questionFor((JSON.parse(block) as { source?: ThemeSource } | null)?.source);
  } catch {
    return QUESTION;
  }
}
