import { useEffect, useMemo, useState, type ReactNode } from "react";
import { useReducedMotion } from "framer-motion";
import type { GreetingPart } from "../greetings";

const START_MS = 280;

/** Character offsets where each LLM-sized token ends: short words land whole,
 *  long ones arrive in three-to-four character pieces, as a model streams them. */
export function tokenBoundaries(text: string): number[] {
  const ends: number[] = [];
  for (const match of text.matchAll(/\s*\S+/g)) {
    const start = match.index ?? 0;
    const word = match[0];
    const lead = word.length - word.trimStart().length;
    if (word.length - lead <= 6) {
      ends.push(start + word.length);
      continue;
    }
    for (let at = start + lead + 4; at < start + word.length; at += 3) ends.push(at);
    ends.push(start + word.length);
  }
  return ends;
}

/** Uneven per-token delay, slower after punctuation, the way streamed text stutters. */
export function tokenDelay(text: string, end: number, index: number): number {
  const base = 42 + ((index * 37) % 5) * 13;
  return /[,.?!]$/.test(text.slice(0, end)) ? base + 90 : base;
}

/**
 * A headline that streams in token by token like a model reply, once, and then
 * stays put: a greeting that keeps rewriting itself pulls the eye off the
 * composer. Every character is laid out from the start and only revealed, so
 * wrapping never shifts as tokens land. Only the first line is shown; reduced
 * motion shows it whole.
 */
export function StreamingGreeting({ lines, projectClassName }: { lines: GreetingPart[][]; projectClassName?: string }) {
  const reduced = useReducedMotion() ?? false;
  const [token, setToken] = useState(0);
  const line = lines[0] ?? [];
  const text = line.map(part => part.text).join("");
  const ends = useMemo(() => tokenBoundaries(text), [text]);

  useEffect(() => {
    if (reduced || token >= ends.length) return;
    const timer = setTimeout(() => setToken(token + 1), token === 0 ? START_MS : tokenDelay(text, ends[token - 1], token));
    return () => clearTimeout(timer);
  }, [reduced, token, ends, text]);

  const shown = reduced ? text.length : token === 0 ? 0 : ends[Math.min(token, ends.length) - 1] ?? text.length;
  const streaming = !reduced && shown < text.length;

  // The caret sits where the reveal has reached, at the end of a part when the
  // reveal stops exactly on a boundary.
  const rendered: ReactNode[] = [];
  let offset = 0;
  let caretPart = -1;
  for (const [partIndex, part] of line.entries()) {
    const from = offset;
    offset += part.text.length;
    const visible = part.text.slice(0, Math.max(0, shown - from));
    const hidden = part.text.slice(visible.length);
    const caret = streaming && caretPart < 0 && shown >= from && shown <= offset;
    if (caret) caretPart = partIndex;
    const styled = part.kind === "project" ? projectClassName : undefined;
    rendered.push(<span key={partIndex}>
      {visible && <span className={styled}>{visible}</span>}
      {caret && <Caret />}
      {hidden && <span className="invisible">{hidden}</span>}
    </span>);
  }

  return <span className="grid">
    <span className="sr-only">{text}</span>
    <span aria-hidden="true" className="col-start-1 row-start-1">
      {rendered}
    </span>
  </span>;
}

/** Zero-width so it never nudges the wrap; the bar hangs off its left edge. */
function Caret() {
  return <span className="relative inline-block w-0 align-baseline">
    <span className="animate-caret-blink absolute bottom-[-0.08em] left-[0.06em] h-[0.9em] w-[0.07em] rounded-full bg-current opacity-70" />
  </span>;
}
