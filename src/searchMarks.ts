// The words a search matched, found in a line of text so the view can mark
// them. Literal and case-insensitive: a term is never read as a pattern, and
// the text is split into plain strings that React renders as text nodes.

export type MarkSegment = { text: string; marked: boolean };

const SPECIAL = /[.*+?^${}()|[\]\\]/g;

/** `text` cut into marked and unmarked runs. Longer terms win where terms
 *  overlap, and an empty term list returns the text as one unmarked run. */
export function markTerms(text: string, terms: readonly string[]): MarkSegment[] {
  const words = [...new Set(terms.map(term => term.trim()).filter(Boolean))].sort((left, right) => right.length - left.length);
  if (!text || words.length === 0) return text ? [{ text, marked: false }] : [];
  const pattern = new RegExp(words.map(word => word.replace(SPECIAL, "\\$&")).join("|"), "giu");
  const segments: MarkSegment[] = [];
  let last = 0;
  for (const match of text.matchAll(pattern)) {
    const start = match.index ?? 0;
    if (start > last) segments.push({ text: text.slice(last, start), marked: false });
    segments.push({ text: match[0], marked: true });
    last = start + match[0].length;
  }
  if (last < text.length) segments.push({ text: text.slice(last), marked: false });
  return segments;
}

/** The words of a typed query, for views whose server sends no term list. */
export function queryTerms(query: string): string[] {
  return query.trim().split(/\s+/).filter(Boolean);
}
