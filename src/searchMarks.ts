export type MarkSegment = { text: string; marked: boolean };

const SPECIAL = /[.*+?^${}()|[\]\\]/g;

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

export function queryTerms(query: string): string[] {
  return query.trim().split(/\s+/).filter(Boolean);
}
