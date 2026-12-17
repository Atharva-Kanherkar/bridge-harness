// The frame around "Ask AI": a panel at the right of Notes whose left edge
// drags. It owns its width, so a drag redraws this frame and not the page or
// the chat beside it.

import clsx from "clsx";
import { useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";

const WIDTH_KEY = "bridge.notes.chatWidth";
export const PANEL_DEFAULT = 384;
export const PANEL_MIN = 320;
export const PANEL_MAX = 720;
/** What the open page keeps beside the panel. The classes below hold the same
 *  bound when the window shrinks after a drag. */
export const PAGE_MIN = 360;
const STEP = 16;

const clamp = (width: number, room = Infinity) => Math.round(Math.max(PANEL_MIN, Math.min(PANEL_MAX, room, width)));

function readWidth(): number {
  try {
    const stored = Number(localStorage.getItem(WIDTH_KEY) ?? PANEL_DEFAULT);
    return Number.isFinite(stored) ? clamp(stored) : PANEL_DEFAULT;
  } catch { return PANEL_DEFAULT; }
}
const writeWidth = (width: number) => { try { localStorage.setItem(WIDTH_KEY, String(width)); } catch { /* storage off */ } };

export function NotesAgentPanel({ listOpen, children }: {
  /** The notes list is showing, so the page has that much less room. */
  listOpen: boolean;
  children: ReactNode;
}) {
  const [width, setWidth] = useState(readWidth);
  const [dragging, setDragging] = useState(false);
  const panel = useRef<HTMLElement>(null);
  const drag = useRef<{ pointerId: number; x: number; from: number; room: number; width: number } | null>(null);

  // What is drawn, which a narrow window can make less than what was chosen,
  // and the most it can be while the page beside it keeps its minimum.
  const measure = () => {
    const drawn = panel.current?.getBoundingClientRect().width || width;
    const page = panel.current?.previousElementSibling?.getBoundingClientRect().width;
    return { drawn, room: page ? drawn + page - PAGE_MIN : Infinity };
  };
  const choose = (next: number) => { setWidth(next); writeWidth(next); };

  const start = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    const { drawn, room } = measure();
    drag.current = { pointerId: event.pointerId, x: event.clientX, from: drawn, room, width };
    setDragging(true);
  };
  const move = (event: PointerEvent<HTMLDivElement>) => {
    const current = drag.current;
    if (current?.pointerId !== event.pointerId) return;
    // The panel is on the right, so dragging left widens it.
    current.width = clamp(current.from + current.x - event.clientX, current.room);
    setWidth(current.width);
  };
  const end = (event: PointerEvent<HTMLDivElement>) => {
    const current = drag.current;
    if (current?.pointerId !== event.pointerId) return;
    drag.current = null;
    setDragging(false);
    writeWidth(current.width);
  };
  const keys = (event: KeyboardEvent<HTMLDivElement>) => {
    const { drawn, room } = measure();
    const next = event.key === "ArrowLeft" ? drawn + STEP
      : event.key === "ArrowRight" ? drawn - STEP
      : event.key === "Home" ? PANEL_MIN
      : event.key === "End" ? PANEL_MAX
      : null;
    if (next === null) return;
    event.preventDefault();
    choose(clamp(next, room));
  };

  return <aside
    ref={panel}
    aria-label="Notes agent panel"
    style={{ "--panel-w": `${width}px` } as CSSProperties}
    // The list is 13.625rem wide and the page keeps 22.5rem.
    className={clsx("relative hidden min-h-0 w-(--panel-w) min-w-80 shrink-0 flex-col border-l border-foreground/8 lg:flex", listOpen ? "max-w-[calc(100%-36.125rem)]" : "max-w-[calc(100%-22.5rem)]")}
  >
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize the Notes agent"
      aria-valuenow={width}
      aria-valuemin={PANEL_MIN}
      aria-valuemax={PANEL_MAX}
      tabIndex={0}
      // oxlint-disable-next-line bridge/no-native-title-tooltip -- a resize handle: a Tip would open under the pointer and follow the drag
      title="Drag to resize · double-click to reset"
      onPointerDown={start}
      onPointerMove={move}
      onPointerUp={end}
      onPointerCancel={end}
      onLostPointerCapture={end}
      onKeyDown={keys}
      onDoubleClick={() => choose(clamp(PANEL_DEFAULT, measure().room))}
      // Mostly inside the panel, clear of the page's scrollbar.
      className={clsx(
        "absolute inset-y-0 -left-1 z-20 w-2.5 cursor-col-resize touch-none select-none outline-none",
        "after:absolute after:inset-y-0 after:left-[3px] after:w-px after:transition-colors",
        dragging ? "after:bg-ring/60" : "after:bg-transparent hover:after:bg-ring/60 focus-visible:after:bg-ring",
      )}
    />
    {children}
  </aside>;
}
