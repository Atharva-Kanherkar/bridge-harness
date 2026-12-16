import { createContext, useCallback, useContext, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { ChevronDown } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { useLook } from "@/components/ui/look";

// Where Bridge's notices go.
//
// In a chat they float in the top right corner. An app screen has its actions
// there, so its notices take a row of their own under the toolbar and push the
// page down: nothing sits under them. The cards are one React tree in both
// places (a portal into an element that moves), so going from a chat to an app
// never restarts a notice's timer.

/** Notices an app screen shows before the rest fold into a count. */
export const NOTICES_SHOWN = 2;

type Tray = { register: (id: string, node: HTMLElement) => () => void; folded: (id: string) => boolean };
const TrayContext = createContext<Tray | null>(null);

/** A notice's place in the tray. `folded`: waiting behind the count, so it is
 *  not drawn and its timer has not started. */
export function useNoticePlace<T extends HTMLElement>(): { ref: RefObject<T>; folded: boolean } {
  const tray = useContext(TrayContext);
  const ref = useRef<T>(null);
  const id = useId();
  const register = tray?.register;
  useLayoutEffect(() => (ref.current && register ? register(id, ref.current) : undefined), [id, register]);
  return { ref, folded: tray?.folded(id) ?? false };
}

/** The element the notices are drawn into. It outlives every screen. */
export function useNoticeHost(): HTMLElement {
  const [host] = useState(() => {
    const element = document.createElement("div");
    element.className = "contents";
    return element;
  });
  return host;
}

export function NoticeTray({ host, children }: { host: HTMLElement; children: ReactNode }) {
  const row = useLook() === "app";
  const [cards, setCards] = useState<{ id: string; node: HTMLElement }[]>([]);
  const [expanded, setExpanded] = useState(false);
  const register = useCallback((id: string, node: HTMLElement) => {
    setCards(current => [...current.filter(card => card.id !== id), { id, node }]
      .sort((a, b) => a.node.compareDocumentPosition(b.node) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1));
    return () => setCards(current => current.filter(card => card.id !== id));
  }, []);
  const waiting = row ? Math.max(0, cards.length - NOTICES_SHOWN) : 0;
  const open = expanded && waiting > 0;
  const tray = useMemo<Tray>(() => ({
    register,
    folded: id => row && !open && cards.findIndex(card => card.id === id) >= NOTICES_SHOWN,
  }), [register, row, open, cards]);
  return createPortal(<TrayContext.Provider value={tray}>
    <div data-slot="notices" className={row ? cn("relative z-20 shrink-0 bg-background", open && "max-h-[40vh] overflow-y-auto") : "contents"}>
      {children}
      {waiting > 0 && <div className="flex items-center border-b border-foreground/8 px-5 py-1">
        <Button variant="ghost" size="compact" aria-expanded={open} onClick={() => setExpanded(value => !value)}>
          {open ? "Show fewer notices" : `${waiting} more ${waiting === 1 ? "notice" : "notices"}`}
          <ChevronDown className={cn("transition-transform", open && "rotate-180")} aria-hidden="true" />
        </Button>
      </div>}
    </div>
  </TrayContext.Provider>, host);
}
