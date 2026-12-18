import { diff } from "./notesDraft";

export interface BlockCodec {
  split: (markdown: string) => string[] | null;
  canon: (block: string) => string;
}

const trimEnd = (text: string) => text.replace(/\s+$/, "");

export function keepUntouched(source: string, output: string, codec: BlockCodec): string {
  if (source === output) return output;
  const before = codec.split(source);
  const after = codec.split(output);
  if (!before || !after) return output;
  const original = before.map(block => codec.canon(block).trim());
  const written = after.map(block => block.trim());
  const from: (number | null)[] = Array.from({ length: written.length }, () => null);
  let a = 0;
  let b = 0;
  const pair = (until: number) => { for (; a < until; a += 1, b += 1) from[b] = a; };
  for (const hunk of diff(original, written)) {
    pair(hunk.start);
    a = hunk.end;
    b += hunk.tokens.length;
  }
  pair(original.length);
  const unclaimed = new Map<string, number[]>();
  const claimed = new Set(from);
  original.forEach((block, index) => { if (!claimed.has(index)) unclaimed.set(block, [...(unclaimed.get(block) ?? []), index]); });
  written.forEach((block, index) => { if (from[index] === null) from[index] = unclaimed.get(block)?.shift() ?? null; });

  let text = "";
  written.forEach((block, index) => {
    const at = from[index];
    const piece = at === null ? (source.includes("\r\n") ? block.replace(/\r?\n/g, "\r\n") : block) : before[at];
    const eol = source.includes("\r\n") ? "\r\n" : "\n";
    if (index === written.length - 1) {
      text += at === before.length - 1 ? piece : trimEnd(piece) + (source.endsWith("\r\n") ? "\r\n" : source.endsWith("\n") ? "\n" : "");
      return;
    }
    text += at !== null && from[index + 1] === at + 1 ? piece : `${trimEnd(piece)}${eol}${eol}`;
  });
  return text;
}

export function splitTitleHeading(text: string, title: string | null | undefined): { head: string; body: string } {
  const heading = /^#[ \t]+(.+?)[ \t]*(?:\r?\n[ \t]*)*(?:\r?\n|$)/.exec(text);
  if (!heading || !title?.trim() || heading[1].trim() !== title.trim()) return { head: "", body: text };
  return { head: heading[0], body: text.slice(heading[0].length) };
}
