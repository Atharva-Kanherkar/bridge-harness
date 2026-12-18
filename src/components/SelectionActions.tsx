import { MessageSquarePlus, TextQuote } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { Button } from "@/components/ui/button";
import { isTypingTarget } from "@/keymap";
import { citedTarget, type ReplyTarget } from "@/replyTo";
import { quoteSelection } from "@/sideChat";

const GAP = 6;
const EDGE = 8;

interface End { right: number; top: number; bottom: number }

interface Piece { node: Text; from: number; to: number }

function canSelect(element: Element): boolean {
  const style = getComputedStyle(element);
  return style.userSelect !== "none" && style.webkitUserSelect !== "none" && style.visibility !== "hidden" && element.checkVisibility?.() !== false;
}

function selectedPieces(range: Range): Piece[] {
  const pieces: Piece[] = [];
  const take = (node: Text) => {
    const from = node === range.startContainer ? range.startOffset : 0;
    const to = node === range.endContainer ? range.endOffset : node.length;
    if (!node.data.slice(from, to).trim()) return;
    const parent = node.parentElement;
    if (parent && canSelect(parent)) pieces.push({ node, from, to });
  };
  const root = range.commonAncestorContainer;
  if (root instanceof Text) { take(root); return pieces; }
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) if (range.intersectsNode(walker.currentNode)) take(walker.currentNode as Text);
  return pieces;
}

function owningEntry(pieces: readonly Piece[]): string | undefined {
  const row = pieces[0].node.parentElement?.closest<HTMLElement>("[data-entry-id]");
  return row && pieces.every(piece => row.contains(piece.node)) ? row.dataset.entryId : undefined;
}

function endOf({ node, from, to }: Piece, transcript: Element): End {
  const range = document.createRange();
  range.setStart(node, from);
  range.setEnd(node, to);
  const lines = typeof range.getClientRects === "function" ? [...range.getClientRects()].filter(rect => rect.width > 0) : [];
  const last = lines[lines.length - 1];
  if (!last) return { right: window.innerWidth / 2, top: window.innerHeight / 2, bottom: window.innerHeight / 2 };
  const view = transcript.getBoundingClientRect();
  const hold = (y: number) => Math.min(Math.max(y, view.top), view.bottom);
  return { right: last.right, top: hold(last.top), bottom: hold(last.bottom) };
}

export function SelectionActions({ onCite, onAskAside }: {
  onCite?: (target: ReplyTarget) => void;
  onAskAside?: (quoted: string) => void;
}) {
  const [end, setEnd] = useState<End | null>(null);
  const rootRef = useRef<HTMLSpanElement>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const picked = useRef<{ text: string; entryId?: string }>({ text: "" });
  const close = useCallback(() => setEnd(null), []);

  useEffect(() => {
    let dragging = false;
    const read = () => {
      if (dragging || barRef.current?.contains(document.activeElement)) return;
      const selection = window.getSelection();
      const transcript = rootRef.current?.parentElement;
      const text = selection?.toString().trim();
      if (!selection || !transcript || selection.isCollapsed || !text) { close(); return; }
      const range = selection.getRangeAt(0);
      const pieces = transcript.contains(range.startContainer) || transcript.contains(range.endContainer) ? selectedPieces(range) : [];
      if (!pieces.length || !pieces.every(piece => transcript.contains(piece.node))) { close(); return; }
      picked.current = { text, entryId: owningEntry(pieces) };
      setEnd(endOf(pieces[pieces.length - 1], transcript));
    };
    const later = () => { window.setTimeout(read, 0); };
    const onMouseDown = (event: MouseEvent) => {
      if (event.target instanceof Node && barRef.current?.contains(event.target)) return;
      dragging = event.button === 0;
      close();
    };
    const onMouseUp = () => { dragging = false; later(); };
    document.addEventListener("selectionchange", later);
    document.addEventListener("mousedown", onMouseDown);
    document.addEventListener("mouseup", onMouseUp);
    document.addEventListener("dragend", onMouseUp);
    return () => {
      document.removeEventListener("selectionchange", later);
      document.removeEventListener("mousedown", onMouseDown);
      document.removeEventListener("mouseup", onMouseUp);
      document.removeEventListener("dragend", onMouseUp);
    };
  }, [close]);

  const open = end !== null;
  useEffect(() => {
    if (!open) return;
    const onScroll = (event: Event) => {
      if (event.target instanceof Node && event.target.contains(rootRef.current)) close();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        close();
        return;
      }
      if (event.key !== "Tab" || isTypingTarget(document.activeElement)) return;
      const buttons = [...barRef.current?.querySelectorAll("button") ?? []];
      const next = buttons[buttons.indexOf(document.activeElement as HTMLButtonElement) + (event.shiftKey ? -1 : 1)];
      if (!next) return;
      event.preventDefault();
      next.focus();
    };
    document.addEventListener("scroll", onScroll, true);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("scroll", onScroll, true);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open, close]);

  const take = () => {
    window.getSelection()?.removeAllRanges();
    close();
    return picked.current;
  };

  return <>
    <span ref={rootRef} className="contents" />
    {end && <SelectionBar end={end} barRef={barRef} onLeave={close}>
      {onCite && <Button variant="ghost" size="compact" onClick={() => { const { text, entryId } = take(); onCite(citedTarget(text, entryId)); }}>
        <TextQuote aria-hidden="true" />
        Cite text
      </Button>}
      {onAskAside && <Button variant="ghost" size="compact" onClick={() => onAskAside(quoteSelection(take().text))}>
        <MessageSquarePlus aria-hidden="true" />
        Ask in side chat
      </Button>}
    </SelectionBar>}
  </>;
}

function SelectionBar({ end, barRef, onLeave, children }: {
  end: End;
  barRef: RefObject<HTMLDivElement>;
  onLeave: () => void;
  children: ReactNode;
}) {
  useLayoutEffect(() => {
    const bar = barRef.current;
    if (!bar) return;
    const within = (value: number, size: number, room: number) => Math.max(EDGE, Math.min(value, room - size - EDGE));
    const below = end.bottom + GAP;
    const top = below + bar.offsetHeight + EDGE <= window.innerHeight ? below : end.top - GAP - bar.offsetHeight;
    bar.style.left = `${within(end.right, bar.offsetWidth, window.innerWidth)}px`;
    bar.style.top = `${within(top, bar.offsetHeight, window.innerHeight)}px`;
  }, [end, barRef]);
  return createPortal(
    <div
      ref={barRef}
      role="group"
      aria-label="Selected text"
      data-selection-actions
      className="u-glass-popover fixed z-50 flex items-center gap-0.5 rounded-float p-1"
      onMouseDown={event => event.preventDefault()}
      onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) onLeave(); }}
    >{children}</div>,
    document.body,
  );
}
