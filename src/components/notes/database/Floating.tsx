import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { clsx } from "clsx";

const NESTED_LAYER = '[data-slot="select-positioner"],[data-slot="popover-positioner"],[data-slot="menu-positioner"]';
const OPEN_NESTED_LAYER = '[data-slot="select-popup"][data-open],[data-slot="popover-popup"][data-open],[data-slot="menu-popup"][data-open]';

export function Floating({ anchor, label, onClose, width = "w-72", children }: { anchor: React.RefObject<HTMLElement>; label: string; onClose: () => void; width?: string; children: ReactNode }) {
  const panel = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState<{ left: number; top?: number; bottom?: number }>({ left: 0, top: 0 });
  useLayoutEffect(() => {
    const update = () => {
      const rect = anchor.current?.getBoundingClientRect();
      if (!rect) return;
      const panelWidth = Math.min(panel.current?.offsetWidth || 288, Math.max(0, window.innerWidth - 16));
      const below = rect.bottom + 320 < window.innerHeight || rect.top < 320;
      // oxlint-disable-next-line react/set-state-in-effect -- placement comes from the anchor's measured box
      setPlace({
        left: Math.max(8, Math.min(rect.left, window.innerWidth - panelWidth - 8)),
        ...(below ? { top: rect.bottom + 4 } : { bottom: window.innerHeight - rect.top + 4 }),
      });
    };
    update();
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, [anchor]);
  useEffect(() => {
    const nested = (target: EventTarget | null) => target instanceof Element && !!target.closest(NESTED_LAYER);
    const outside = (event: MouseEvent) => {
      const target = event.target as Node;
      if (nested(event.target)) return;
      if (!panel.current?.contains(target) && !anchor.current?.contains(target)) onClose();
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || document.querySelector(OPEN_NESTED_LAYER)) return;
      event.stopPropagation(); onClose();
    };
    document.addEventListener("mousedown", outside);
    document.addEventListener("keydown", escape, true);
    return () => { document.removeEventListener("mousedown", outside); document.removeEventListener("keydown", escape, true); };
  }, [anchor, onClose]);
  return createPortal(<div
    ref={panel}
    role="dialog"
    aria-label={label}
    style={place}
    onKeyDown={event => event.stopPropagation()}
    className={clsx("fixed z-50 max-h-[calc(100dvh-1rem)] max-w-[calc(100vw-1rem)] overflow-y-auto rounded-panel bg-popover p-1.5 text-popover-foreground shadow-xl ring-1 ring-border", width)}
  >{children}</div>, document.body);
}
