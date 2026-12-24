import { useCallback, useEffect, useRef, useState, type PointerEvent } from "react";
import { useLatest } from "./useLatest";

export type ResizeDragOptions = {
  /** The width on screen, which a drag starts from. */
  width: number;
  /** The edge of the panel the handle sits on. */
  edge: "left" | "right";
  /** The handle is on screen. A drag ends when it goes away. */
  enabled: boolean;
  /** At most once a frame while dragging. The width is not clamped. */
  onResize: (width: number) => void;
  /** Once, when a drag that moved ends for any reason. */
  onCommit: (width: number) => void;
};

type Drag = {
  target: HTMLElement;
  pointerId: number;
  startX: number;
  x: number;
  width: number;
  direction: 1 | -1;
  moved: boolean;
  frame: number | undefined;
  unlisten: () => void;
};

const widthOf = (drag: Drag) => drag.width + (drag.x - drag.startX) * drag.direction;

/** Pointer handling for a divider that resizes the panel beside it. */
export function useResizeDrag<T extends HTMLElement>(options: ResizeDragOptions) {
  const latest = useLatest(options);
  const live = useRef<Drag | null>(null);
  const [dragging, setDragging] = useState(false);

  const finish = useCallback(() => {
    const drag = live.current;
    if (!drag) return;
    // Releasing capture dispatches lostpointercapture, which calls this again.
    live.current = null;
    if (drag.frame !== undefined) cancelAnimationFrame(drag.frame);
    drag.unlisten();
    if (drag.target.hasPointerCapture?.(drag.pointerId)) drag.target.releasePointerCapture(drag.pointerId);
    document.body.style.cursor = "";
    document.body.style.userSelect = "";
    setDragging(false);
    if (drag.moved) latest.current.onCommit(widthOf(drag));
  }, [latest]);

  useEffect(() => finish, [finish]);
  const { enabled } = options;
  useEffect(() => { if (!enabled) finish(); }, [enabled, finish]);

  const onPointerDown = (event: PointerEvent<T>) => {
    // Ctrl-click opens the context menu on macOS, which can swallow the release.
    if (event.button !== 0 || event.ctrlKey || live.current) return;
    event.preventDefault();
    event.stopPropagation();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    window.addEventListener("blur", finish);
    live.current = {
      target: event.currentTarget,
      pointerId: event.pointerId,
      startX: event.clientX,
      x: event.clientX,
      width: options.width,
      direction: options.edge === "right" ? 1 : -1,
      moved: false,
      frame: undefined,
      unlisten: () => window.removeEventListener("blur", finish),
    };
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
    setDragging(true);
  };

  const onPointerMove = (event: PointerEvent<T>) => {
    const drag = live.current;
    if (drag?.pointerId !== event.pointerId) return;
    if (event.buttons === 0) { finish(); return; }
    if (event.clientX === drag.x) return;
    drag.x = event.clientX;
    drag.moved = true;
    drag.frame ??= requestAnimationFrame(() => {
      drag.frame = undefined;
      latest.current.onResize(widthOf(drag));
    });
  };

  const onPointerUp = (event: PointerEvent<T>) => {
    const drag = live.current;
    if (drag?.pointerId !== event.pointerId) return;
    if (event.clientX !== drag.x) {
      drag.x = event.clientX;
      drag.moved = true;
    }
    finish();
  };

  const onInterrupt = (event: PointerEvent<T>) => {
    if (live.current?.pointerId === event.pointerId) finish();
  };

  return {
    dragging,
    handlers: { onPointerDown, onPointerMove, onPointerUp, onPointerCancel: onInterrupt, onLostPointerCapture: onInterrupt },
  };
}
