// The Notes page folded onto a message: pure, so the phone can fold it too.

export const NOTES_CONTEXT_FENCE = "notes-context";

/** Undo `withNotesContext` for display: what was typed, and the page apart. */
export function splitNotesContext(text: string): { text: string; context: string | null } {
  const opening = [...text.matchAll(new RegExp(`(\`{3,})${NOTES_CONTEXT_FENCE}\n`, "g"))].pop();
  if (!opening || opening.index === undefined) return { text, context: null };
  const fence = opening[1];
  const rest = text.slice(opening.index + opening[0].length);
  const body = rest.endsWith(`\n${fence}`) ? rest.slice(0, -fence.length - 1) : rest.replace(/\n?`{3,}\s*$/, "");
  return { text: text.slice(0, opening.index).trimEnd(), context: body };
}
