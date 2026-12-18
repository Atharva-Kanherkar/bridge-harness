import { Fragment, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { useLatest } from "../useLatest";

export type MeasureText = (text: string) => number | null;

export function pickRung(rungs: readonly string[], width: number, measure: MeasureText): string | null {
  let best: { rung: string; width: number } | null = null;
  let narrowest: { rung: string; width: number } | null = null;
  for (const rung of rungs) {
    const measured = measure(rung);
    if (measured === null) return null;
    if (!narrowest || measured < narrowest.width) narrowest = { rung, width: measured };
    if (measured <= width + 0.5 && (!best || measured > best.width)) best = { rung, width: measured };
  }
  return (best ?? narrowest)?.rung ?? null;
}

const fold = (word: string) => word.toLowerCase().replace(/[^\p{L}\p{N}#]/gu, "");

export function addedWords(previous: string, next: string): boolean[] {
  const left = new Map<string, number>();
  for (const word of previous.split(/\s+/)) left.set(fold(word), (left.get(fold(word)) ?? 0) + 1);
  return next.split(/\s+/).filter(Boolean).map(word => {
    const count = left.get(fold(word)) ?? 0;
    if (count > 0) left.set(fold(word), count - 1);
    return count === 0;
  });
}

let context: OffscreenCanvasRenderingContext2D | null | undefined;
const widths = new Map<string, number>();

function textWidth(text: string, font: string): number | null {
  if (context === undefined) {
    context = typeof OffscreenCanvas === "function" ? new OffscreenCanvas(1, 1).getContext("2d") : null;
  }
  if (!context) return null;
  const key = `${font}\n${text}`;
  let width = widths.get(key);
  if (width === undefined) {
    context.font = font;
    width = context.measureText(text).width;
    if (widths.size > 4000) widths.clear();
    widths.set(key, width);
  }
  return width;
}

function measureIn(element: HTMLElement): MeasureText {
  const style = getComputedStyle(element);
  const font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
  const spacing = Number.parseFloat(style.letterSpacing) || 0;
  return text => {
    const width = textWidth(text, font);
    return width === null ? null : width + spacing * [...text].length;
  };
}

const watched = new Map<Element, (width: number) => void>();
let observer: ResizeObserver | undefined;

function refitAll() {
  widths.clear();
  for (const [element, refit] of watched) refit(element.getBoundingClientRect().width);
}

function watch(element: Element, refit: (width: number) => void): () => void {
  if (typeof ResizeObserver === "undefined") return () => {};
  observer ??= new ResizeObserver(entries => {
    for (const entry of entries) watched.get(entry.target)?.(entry.contentRect.width);
  });
  if (watched.size === 0) document.fonts?.addEventListener?.("loadingdone", refitAll);
  watched.set(element, refit);
  observer.observe(element);
  return () => {
    observer?.unobserve(element);
    watched.delete(element);
    if (watched.size === 0) document.fonts?.removeEventListener?.("loadingdone", refitAll);
  };
}

const useIsomorphicLayoutEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;

const WORD_STAGGER_MS = 35;

export function FittedTitle({ title, ladder, className }: {
  title: string;
  ladder?: readonly string[];
  className?: string;
}) {
  const ref = useRef<HTMLSpanElement>(null);
  const [shown, setShown] = useState<{ text: string; from: string | null } | null>(null);
  const titleRef = useLatest(title);
  const mounted = useRef(false);
  const rungs = ladder && ladder.length > 1 ? ladder : null;
  const key = rungs?.join("\n") ?? "";

  useIsomorphicLayoutEffect(() => {
    const element = ref.current;
    if (!element || !rungs) {
      setShown(null);
      return;
    }
    let quiet = !mounted.current;
    const refit = (width: number) => {
      const text = pickRung(rungs, width, measureIn(element));
      setShown(current => {
        if (text === null) return null;
        if (current?.text === text) return current;
        return { text, from: quiet ? null : current?.text ?? titleRef.current };
      });
    };
    refit(element.getBoundingClientRect().width);
    quiet = false;
    mounted.current = true;
    return watch(element, refit);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, className]);

  const text = shown?.text ?? title;
  const from = shown?.from ?? null;
  if (from === null) {
    return <span ref={ref} className={className}>{text}</span>;
  }
  const added = addedWords(from, text);
  const order: number[] = [];
  let next = 0;
  for (const isAdded of added) order.push(isAdded ? next++ : -1);
  return (
    <span ref={ref} className={className}>
      {text.split(/\s+/).filter(Boolean).map((word, index) => (
        <Fragment key={index}>
          {index > 0 && " "}
          {added[index] ? (
            <span
              key={text}
              className="title-word-in"
              style={{ "--title-word-delay": `${order[index] * WORD_STAGGER_MS}ms` } as CSSProperties}
            >
              {word}
            </span>
          ) : word}
        </Fragment>
      ))}
    </span>
  );
}
