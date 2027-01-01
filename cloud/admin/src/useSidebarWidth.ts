import { type KeyboardEvent, type PointerEvent, useEffect, useState } from "react";

/** The sidebar's widths in pixels: what a name needs, what leaves the page its room, and where it starts. */
export const SIDEBAR_WIDTH = { min: 200, max: 400, start: 240, step: 16 };
const KEY = "bridge.console.sidebarWidth";

const clamp = (width: number) => Math.min(SIDEBAR_WIDTH.max, Math.max(SIDEBAR_WIDTH.min, Math.round(width)));

function storedWidth(): number {
  try {
    const stored = Number.parseInt(window.localStorage.getItem(KEY) ?? "", 10);
    return Number.isNaN(stored) ? SIDEBAR_WIDTH.start : clamp(stored);
  } catch {
    // Storage is blocked in this browser: the sidebar starts at its own width.
    return SIDEBAR_WIDTH.start;
  }
}

/**
 * The sidebar's width, kept in this browser, and the handle that changes it:
 * drag it, press the arrow keys, Home or End on it, or double-click it to go
 * back to where it started.
 */
export function useSidebarWidth() {
  const [width, setWidth] = useState(storedWidth);
  /** Where a drag began: the pointer that holds the handle, its place, and the width then. */
  const [drag, setDrag] = useState<{ pointer: number; x: number; width: number } | null>(null);

  useEffect(() => {
    if (drag) return;
    try {
      window.localStorage.setItem(KEY, String(width));
    } catch {
      // Storage is blocked: the width lasts as long as the page.
    }
  }, [width, drag]);

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    // No text selection while dragging; the handle still takes the focus its keys need.
    event.preventDefault();
    event.currentTarget.focus();
    event.currentTarget.setPointerCapture(event.pointerId);
    setDrag({ pointer: event.pointerId, x: event.clientX, width });
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (drag?.pointer === event.pointerId) setWidth(clamp(drag.width + event.clientX - drag.x));
  };
  const onDragEnd = (event: PointerEvent<HTMLDivElement>) => {
    if (drag?.pointer === event.pointerId) setDrag(null);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const next = { ArrowLeft: width - SIDEBAR_WIDTH.step, ArrowRight: width + SIDEBAR_WIDTH.step, Home: SIDEBAR_WIDTH.min, End: SIDEBAR_WIDTH.max }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    setWidth(clamp(next));
  };

  return {
    width,
    dragging: drag !== null,
    handle: {
      onPointerDown,
      onPointerMove,
      onPointerUp: onDragEnd,
      onPointerCancel: onDragEnd,
      onKeyDown,
      onDoubleClick: () => setWidth(SIDEBAR_WIDTH.start),
    },
  };
}
