import { MessageSquarePlus, TextQuote } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { Button } from "@/components/ui/button";
import { isTypingTarget } from "@/keymap";
import { citedTarget, type ReplyTarget } from "@/replyTo";
import { quoteSelection } from "@/sideChat";

/** Space between the bar and the selected line, and between the bar and the window's edge. */
const GAP = 6;
const EDGE = 8;

/** Where a selection ends, in window coordinates. */
interface End { right: number; top: number; bottom: number }

/** One text node of a selection, and the part of it that is selected. */
interface Piece { node: Text; from: number; to: number }

/** Whether text in `element` can be selected: on screen, and not `select-none`. */
function canSelect(element: Element): boolean {
  const style = getComputedStyle(element);
  return style.userSelect !== "none" && style.webkitUserSelect !== "none" && style.visibility !== "hidden" && element.checkVisibility?.() !== false;
}

/**
 * The words of a range that a person sees selected. Where the range ends says
 * little: a WebKit triple click picks one paragraph and ends at the start of
 * the next text that can be selected, which after the last message is the end
 * of the page. What lies between is hidden or `select-none`, so it was never picked.
 */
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

/** The transcript row that holds the whole selection, by its forest entry. */
function owningEntry(pieces: readonly Piece[]): string | undefined {
  const row = pieces[0].node.parentElement?.closest<HTMLElement>("[data-entry-id]");
  return row && pieces.every(piece => row.contains(piece.node)) ? row.dataset.entryId : undefined;
}

/** The end of the last selected line, held to the part of the transcript on screen. */
function endOf({ node, from, to }: Piece, transcript: Element): End {
  const range = document.createRange();
  range.setStart(node, from);
  range.setEnd(node, to);
  // jsdom's Range has no geometry; the bar still opens there.
  const lines = typeof range.getClientRects === "function" ? [...range.getClientRects()].filter(rect => rect.width > 0) : [];
  const last = lines[lines.length - 1];
  if (!last) return { right: window.innerWidth / 2, top: window.innerHeight / 2, bottom: window.innerHeight / 2 };
  const view = transcript.getBoundingClientRect();
  const hold = (y: number) => Math.min(Math.max(y, view.top), view.bottom);
  return { right: last.right, top: hold(last.top), bottom: hold(last.bottom) };
}

/**
 * The actions on text selected in the transcript: cite it in the composer, or
 * ask a side chat about it. Neither sends anything in this chat. Mount it as a
 * direct child of the transcript's scroller, which is the area it speaks for:
 * a selection in the side chat panel or the rest of the window is not its own.
 */
export function SelectionActions({ onCite, onAskAside }: {
  onCite?: (target: ReplyTarget) => void;
  onAskAside?: (quoted: string) => void;
}) {
  const [end, setEnd] = useState<End | null>(null);
  const rootRef = useRef<HTMLSpanElement>(null);
  const barRef = useRef<HTMLDivElement>(null);
  // What the bar was raised for. Focusing one of its buttons drops the
  // browser's own selection, so it cannot be read again on a press.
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
      // Neither end in the transcript: another pane's text, however long.
      const pieces = transcript.contains(range.startContainer) || transcript.contains(range.endContainer) ? selectedPieces(range) : [];
      if (!pieces.length || !pieces.every(piece => transcript.contains(piece.node))) { close(); return; }
      picked.current = { text, entryId: owningEntry(pieces) };
      setEnd(endOf(pieces[pieces.length - 1], transcript));
    };
    // After the browser has settled the selection a press or a key made.
    const later = () => { window.setTimeout(read, 0); };
    const onMouseDown = (event: MouseEvent) => {
      if (event.target instanceof Node && barRef.current?.contains(event.target)) return;
      // Hidden until the button comes up: a bar under a moving pointer would
      // be dragged into the selection.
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
      // A terminal or a list scrolling beside the chat moves nothing here.
      if (event.target instanceof Node && event.target.contains(rootRef.current)) close();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        // The nearest layer: an expanded pane or fullscreen waits for the next press.
        event.preventDefault();
        event.stopPropagation();
        close();
        return;
      }
      if (event.key !== "Tab" || isTypingTarget(document.activeElement)) return;
      // The bar is drawn at the end of the page, so the browser's own Tab
      // order would reach it last.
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

  // The selection goes first: clearing it later would take the caret the
  // composer has just been given.
  const take = () => {
    window.getSelection()?.removeAllRanges();
    close();
    return picked.current;
  };

  return <>
    {/* Finds the scroller it sits in. `contents` keeps it out of the layout. */}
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

/** The floating bar itself, on `<body>`: the transcript's own containment would move a fixed box with it. */
function SelectionBar({ end, barRef, onLeave, children }: {
  end: End;
  barRef: RefObject<HTMLDivElement>;
  onLeave: () => void;
  children: ReactNode;
}) {
  // Measured, then placed, before the first paint.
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
      // Keeps the selection drawn while the mouse presses a button.
      onMouseDown={event => event.preventDefault()}
      onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) onLeave(); }}
    >{children}</div>,
    document.body,
  );
}
