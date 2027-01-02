import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { cn } from "@/lib/utils";
import { Tip } from "@/components/ui/tooltip";

// A small floating panel anchored under its trigger. It is portalled to the body
// on fixed coordinates because both callers sit inside a scrolling container that
// would otherwise clip an absolutely positioned panel — and for the same reason it
// closes on scroll rather than drifting away from the control that opened it.
// `openAt` opens the same panel at a pointer position, for a context menu; focus
// then returns to the element that was focused when it opened. `openBeside`
// opens it against a link, and stays with the link when the text scrolls.

type MenuAnchor = {
  left: number;
  top: number;
  /** Set when the panel sits above its trigger, so a shorter list stays next to it. */
  bottom?: number;
  /** The room on the side the panel opened to. */
  room?: number;
};

/** The side of the trigger with room for the panel, or the larger side when neither has it. */
function besideTrigger(rect: DOMRect, width: number, height: number, gap: number): MenuAnchor {
  const below = window.innerHeight - rect.bottom - gap - 8;
  const above = rect.top - gap - 8;
  const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8));
  return below >= height || below >= above
    ? { left, top: rect.bottom + gap, room: below }
    : { left, top: 8, bottom: window.innerHeight - rect.top + gap, room: above };
}

type Beside = { target: Element | DOMRect; line: number };

function besideRect({ target, line }: Beside): DOMRect {
  return target instanceof Element ? target.getClientRects()[line] ?? target.getBoundingClientRect() : target;
}

export type MenuPanelController<T extends HTMLElement> = {
  open: boolean;
  openSeq: number;
  anchor: MenuAnchor;
  triggerRef: RefObject<T>;
  panelRef: RefObject<HTMLDivElement>;
  width: number;
  height: number;
  toggle: () => void;
  /** Open at a viewport point (a right-click), clamped to stay on screen. */
  openAt: (point: { x: number; y: number }, returnFocus?: HTMLElement | null) => void;
  /** Open beside an element or a place on screen; `point` picks the line of an
   *  element that wraps. The element that opened it closes it again. */
  openBeside: (target: Element | DOMRect, point?: { x: number; y: number }) => void;
  close: () => void;
  /** Hand focus back to the trigger, or to what had it before `openAt`. */
  restoreFocus: () => void;
  /** Whether `element` is where focus sat when the panel opened. */
  isOrigin: (element: Element | null) => boolean;
};

/** `gap` is the space between the trigger and the panel: 6px for a chat
 *  menu, 11px for an app toolbar's, which drops past the toolbar's hairline.
 *  `beside` is for a tall panel: it opens to the side of the trigger that has
 *  room, never covers the trigger, and stays with it through a resize.
 *  `anchorTo` anchors the panel to a button that another control draws, for a
 *  panel opened from inside another menu. */
export function useMenuPanel<T extends HTMLElement>({ width, height, gap = 6, beside = false, anchorTo }: { width: number; height: number; gap?: number; beside?: boolean; anchorTo?: RefObject<T> }): MenuPanelController<T> {
  const [open, setOpen] = useState(false);
  const [openSeq, setOpenSeq] = useState(0);
  const [anchor, setAnchor] = useState<MenuAnchor>({ left: 0, top: 0 });
  const ownTrigger = useRef<T>(null);
  const triggerRef = anchorTo ?? ownTrigger;
  const panelRef = useRef<HTMLDivElement>(null);
  const origin = useRef<HTMLElement | null>(null);
  const openedFrom = useRef<HTMLElement | null>(null);
  const besideRef = useRef<Beside | null>(null);

  const close = useCallback(() => setOpen(false), []);
  const restoreFocus = useCallback(() => {
    window.requestAnimationFrame(() => {
      const active = document.activeElement;
      if (active && active !== document.body && !panelRef.current?.contains(active)) return;
      const target = origin.current?.isConnected ? origin.current : triggerRef.current;
      if (target?.isConnected) target.focus();
    });
  }, [triggerRef]);
  const isOrigin = useCallback(
    (element: Element | null) => element !== null && (element === triggerRef.current || element === origin.current || element === openedFrom.current),
    [triggerRef],
  );

  const openAt = useCallback((point: { x: number; y: number }, returnFocus?: HTMLElement | null) => {
    const clampedWidth = Math.min(width, Math.max(0, window.innerWidth - 16));
    const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    besideRef.current = null;
    openedFrom.current = active;
    origin.current = returnFocus ?? (active && active !== document.body ? active : null);
    setAnchor({
      left: Math.max(8, Math.min(point.x, window.innerWidth - clampedWidth - 8)),
      top: Math.max(8, Math.min(point.y, window.innerHeight - height - 8)),
    });
    setOpen(true);
    setOpenSeq(n => n + 1);
  }, [width, height]);

  const openBeside = useCallback((target: Element | DOMRect, point?: { x: number; y: number }) => {
    const again = target instanceof Element && besideRef.current?.target === target;
    const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const line = point && target instanceof Element
      ? [...target.getClientRects()].findIndex(rect => point.x >= rect.left && point.x <= rect.right && point.y >= rect.top && point.y <= rect.bottom)
      : 0;
    const next = { target, line: Math.max(0, line) };
    besideRef.current = next;
    openedFrom.current = active;
    origin.current = active && active !== document.body ? active : null;
    setAnchor(besideTrigger(besideRect(next), Math.min(width, Math.max(0, window.innerWidth - 16)), height, gap));
    setOpen(current => !(current && again));
    setOpenSeq(n => n + 1);
  }, [width, height, gap]);

  const toggle = useCallback(() => {
    besideRef.current = null;
    origin.current = null;
    openedFrom.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setOpen(current => {
      if (current) return false;
      const rect = triggerRef.current?.getBoundingClientRect();
      if (rect) {
        const clampedWidth = Math.min(width, Math.max(0, window.innerWidth - 16));
        setAnchor(beside ? besideTrigger(rect, clampedWidth, height, gap) : {
          left: Math.max(8, Math.min(rect.right - clampedWidth, window.innerWidth - clampedWidth - 8)),
          top: Math.max(8, Math.min(rect.bottom + gap, window.innerHeight - height - 8)),
        });
      }
      return true;
    });
  }, [width, height, gap, beside, triggerRef]);

  // A resized window, sidebar or dock resizes something around the trigger.
  useEffect(() => {
    const trigger = triggerRef.current;
    if (!open || !beside || !trigger) return;
    const place = () => {
      const rect = trigger.getBoundingClientRect();
      // In a small window the dock slides over the chat. A menu whose trigger is covered has nothing to belong to.
      const top = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      if (!top || !(trigger.contains(top) || panelRef.current?.contains(top))) return close();
      setAnchor(besideTrigger(rect, Math.min(width, Math.max(0, window.innerWidth - 16)), height, gap));
    };
    const observer = new ResizeObserver(place);
    for (let element: HTMLElement | null = trigger; element; element = element.parentElement) observer.observe(element);
    window.addEventListener("resize", place);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", place);
    };
  }, [open, beside, width, height, gap, close, triggerRef]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: Event) => {
      const target = event.target as Node;
      if (triggerRef.current?.contains(target) || panelRef.current?.contains(target)) return;
      const opener = besideRef.current?.target;
      if (opener instanceof Element && opener.contains(target)) return;
      close();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        close();
        restoreFocus();
      }
    };
    const onScroll = (event: Event) => {
      if (panelRef.current?.contains(event.target as Node)) return;
      const opener = besideRef.current;
      if (!(opener?.target instanceof Element) || !opener.target.isConnected) return close();
      const rect = besideRect(opener);
      const top = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      if (!top || !(opener.target.contains(top) || panelRef.current?.contains(top))) return close();
      setAnchor(besideTrigger(rect, Math.min(width, Math.max(0, window.innerWidth - 16)), height, gap));
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    window.addEventListener("scroll", onScroll, true);
    if (!beside) window.addEventListener("resize", close);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", close);
    };
  }, [open, beside, width, height, gap, close, restoreFocus, triggerRef]);

  return { open, openSeq, anchor, triggerRef, panelRef, width, height, toggle, openAt, openBeside, close, restoreFocus, isOrigin };
}

/**
 * The menu surface: 6px corners, a hairline, 36px rows and a short drop-in. It
 * is as tall as its rows and moves up when it would pass the window's edge, so
 * `height` is only its first guess.
 */
export function MenuPanel<T extends HTMLElement>({
  controller,
  label,
  className,
  children,
}: {
  controller: MenuPanelController<T>;
  label: string;
  className?: string;
  children: ReactNode;
}) {
  const { open, openSeq, anchor, panelRef, isOrigin } = controller;
  const [top, setTop] = useState(anchor.top);
  useLayoutEffect(() => {
    const height = panelRef.current?.offsetHeight ?? 0;
    // oxlint-disable-next-line react/set-state-in-effect -- the panel is placed from its own measured height
    setTop(height ? Math.max(8, Math.min(anchor.top, window.innerHeight - height - 8)) : anchor.top);
  }, [open, openSeq, anchor.top, panelRef, children]);
  useEffect(() => {
    if (!open) return;
    const panel = panelRef.current;
    if (!panel) return;
    let frame: number | undefined;
    const focusFirstItem = () => {
      if (panel.contains(document.activeElement)) return;
      if (!isOrigin(document.activeElement) && document.activeElement !== document.body) return;
      panel.querySelector<HTMLElement>('[role^="menuitem"]:not([disabled])')?.focus();
    };
    const scheduleFocus = () => {
      if (frame !== undefined) window.cancelAnimationFrame(frame);
      frame = window.requestAnimationFrame(focusFirstItem);
    };
    const observer = new MutationObserver(scheduleFocus);
    observer.observe(panel, { childList: true, subtree: true });
    scheduleFocus();
    return () => {
      observer.disconnect();
      if (frame !== undefined) window.cancelAnimationFrame(frame);
    };
  }, [open, openSeq, panelRef, isOrigin]);

  // A menu leaves the way it came, so it is drawn a moment longer than
  // it is open. Where nothing animates it goes at once.
  const [leaving, setLeaving] = useState(false);
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    setLeaving(!open);
  }
  useLayoutEffect(() => {
    if (!leaving) return;
    const seconds = panelRef.current ? Number.parseFloat(getComputedStyle(panelRef.current).animationDuration) : 0;
    // oxlint-disable-next-line react/set-state-in-effect -- only the drawn panel knows whether it animates
    if (!(seconds > 0.001)) return setLeaving(false);
    const timer = window.setTimeout(() => setLeaving(false), seconds * 1000);
    return () => window.clearTimeout(timer);
  }, [leaving, panelRef]);

  if (!open && !leaving) return null;
  return createPortal(
    <div
      ref={controller.panelRef}
      role="menu"
      aria-label={label}
      aria-hidden={open ? undefined : true}
      onClickCapture={event => {
        const item = (event.target as Element).closest<HTMLElement>('[role^="menuitem"]');
        if (!item || item.hasAttribute("disabled") || item.hasAttribute("data-keep-open")) return;
        controller.restoreFocus();
      }}
      onKeyDown={event => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          controller.close();
          controller.restoreFocus();
          return;
        }
        const items = [...event.currentTarget.querySelectorAll<HTMLElement>('[role^="menuitem"]:not([disabled])')];
        if (!items.length) return;
        const current = Math.max(0, items.indexOf(document.activeElement as HTMLElement));
        const next = event.key === "ArrowDown"
          ? (current + 1) % items.length
          : event.key === "ArrowUp"
          ? (current - 1 + items.length) % items.length
          : event.key === "Home"
          ? 0
          : event.key === "End"
          ? items.length - 1
          : null;
        if (next === null) return;
        event.preventDefault();
        items[next]?.focus();
      }}
      style={{
        left: anchor.left,
        top: anchor.bottom !== undefined ? undefined : anchor.room === undefined ? top : anchor.top,
        bottom: anchor.bottom,
        width: controller.width,
        maxHeight: anchor.room !== undefined ? Math.min(controller.height, anchor.room) : "min(26rem, calc(100dvh - 1rem))",
      }}
      className={cn(
        "fixed z-50 max-w-[calc(100vw-1rem)] overflow-y-auto rounded-float border border-foreground/12 bg-menu p-1.5 text-ui font-normal text-popover-foreground shadow-xl",
        open ? "animate-menu-in" : "pointer-events-none animate-menu-out",
        className,
      )}
    >
      {children}
    </div>,
    document.body,
  );
}

/** One row in a menu: an optional leading mark, a label, and optional trailing text. */
export function MenuItem({
  label,
  onClick,
  leading,
  trailing,
  role = "menuitem",
  checked,
  destructive,
  disabled,
  ariaLabel,
  hint,
  keepOpen,
}: {
  label: string;
  onClick: () => void;
  /** The menu stays, and keeps focus, because the row shows its own result. */
  keepOpen?: boolean;
  /** Names the item when the visible label needs its subject, e.g. "Archive <chat>". */
  ariaLabel?: string;
  /** Hover hint: what the choice means. */
  hint?: string;
  leading?: ReactNode;
  trailing?: ReactNode;
  role?: "menuitem" | "menuitemradio" | "menuitemcheckbox";
  checked?: boolean;
  destructive?: boolean;
  disabled?: boolean;
}) {
  return (
    <Tip label={hint} side="right">
    <button
      type="button"
      role={role}
      aria-label={ariaLabel}
      aria-checked={role === "menuitem" ? undefined : !!checked}
      disabled={disabled}
      data-keep-open={keepOpen || undefined}
      tabIndex={-1}
      onClick={onClick}
      className={cn(
        "flex h-9 w-full items-center gap-2.5 rounded-app px-2.5 text-left text-ui outline-none transition-colors disabled:opacity-40 [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-3.75 [&_.lucide]:stroke-[1.6]",
        // The fill follows focus as well as the pointer: the first item is
        // focused when the menu opens, and arrows move it.
        destructive ? "text-destructive hover:bg-destructive/10 focus:bg-destructive/10" : "hover:bg-foreground/6 focus:bg-foreground/6",
      )}
    >
      {leading}
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {trailing}
    </button>
    </Tip>
  );
}

/** What the menu acts on, above its rows: an address or a path, in full up to three lines. */
export function MenuDetail({ children }: { children: string }) {
  return <p className="line-clamp-3 px-2.5 pt-1 pb-1.5 font-mono text-caption break-all text-muted-foreground">{children}</p>;
}

export function MenuSeparator() {
  return <div role="separator" className="my-1 border-t border-foreground/10" />;
}
