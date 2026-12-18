import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { cn } from "@/lib/utils";
import { useLook } from "@/components/ui/look";
import { Tip } from "@/components/ui/tooltip";

export type MenuPanelController<T extends HTMLElement> = {
  open: boolean;
  openSeq: number;
  anchor: { left: number; top: number };
  triggerRef: RefObject<T>;
  panelRef: RefObject<HTMLDivElement>;
  width: number;
  height: number;
  toggle: () => void;
  openAt: (point: { x: number; y: number }, returnFocus?: HTMLElement | null) => void;
  close: () => void;
  restoreFocus: () => void;
  isOrigin: (element: Element | null) => boolean;
};

export function useMenuPanel<T extends HTMLElement>({ width, height, gap = 6 }: { width: number; height: number; gap?: number }): MenuPanelController<T> {
  const [open, setOpen] = useState(false);
  const [openSeq, setOpenSeq] = useState(0);
  const [anchor, setAnchor] = useState({ left: 0, top: 0 });
  const triggerRef = useRef<T>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const origin = useRef<HTMLElement | null>(null);
  const openedFrom = useRef<HTMLElement | null>(null);

  const close = useCallback(() => setOpen(false), []);
  const restoreFocus = useCallback(() => {
    window.requestAnimationFrame(() => {
      const active = document.activeElement;
      if (active && active !== document.body && !panelRef.current?.contains(active)) return;
      const target = origin.current?.isConnected ? origin.current : triggerRef.current;
      if (target?.isConnected) target.focus();
    });
  }, []);
  const isOrigin = useCallback(
    (element: Element | null) => element !== null && (element === triggerRef.current || element === origin.current || element === openedFrom.current),
    [],
  );

  const openAt = useCallback((point: { x: number; y: number }, returnFocus?: HTMLElement | null) => {
    const clampedWidth = Math.min(width, Math.max(0, window.innerWidth - 16));
    const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    openedFrom.current = active;
    origin.current = returnFocus ?? (active && active !== document.body ? active : null);
    setAnchor({
      left: Math.max(8, Math.min(point.x, window.innerWidth - clampedWidth - 8)),
      top: Math.max(8, Math.min(point.y, window.innerHeight - height - 8)),
    });
    setOpen(true);
    setOpenSeq(n => n + 1);
  }, [width, height]);

  const toggle = useCallback(() => {
    origin.current = null;
    openedFrom.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setOpen(current => {
      if (current) return false;
      const rect = triggerRef.current?.getBoundingClientRect();
      if (rect) {
        const clampedWidth = Math.min(width, Math.max(0, window.innerWidth - 16));
        setAnchor({
          left: Math.max(8, Math.min(rect.right - clampedWidth, window.innerWidth - clampedWidth - 8)),
          top: Math.max(8, Math.min(rect.bottom + gap, window.innerHeight - height - 8)),
        });
      }
      return true;
    });
  }, [width, height, gap]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: Event) => {
      const target = event.target as Node;
      if (triggerRef.current?.contains(target) || panelRef.current?.contains(target)) return;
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
      close();
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", close);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", close);
    };
  }, [open, close, restoreFocus]);

  return { open, openSeq, anchor, triggerRef, panelRef, width, height, toggle, openAt, close, restoreFocus, isOrigin };
}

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
  const app = useLook() === "app";
  const [top, setTop] = useState(anchor.top);
  useLayoutEffect(() => {
    const height = app ? panelRef.current?.offsetHeight ?? 0 : 0;
    // oxlint-disable-next-line react/set-state-in-effect -- the panel is placed from its own measured height
    setTop(height ? Math.max(8, Math.min(anchor.top, window.innerHeight - height - 8)) : anchor.top);
  }, [app, open, openSeq, anchor.top, panelRef, children]);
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

  if (!controller.open) return null;
  return createPortal(
    <div
      ref={controller.panelRef}
      role="menu"
      aria-label={label}
      onClickCapture={event => {
        const item = (event.target as Element).closest<HTMLElement>('[role^="menuitem"]');
        if (!item || item.hasAttribute("disabled")) return;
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
        top: app ? top : anchor.top,
        width: controller.width,
        maxHeight: app ? "min(26rem, calc(100dvh - 1rem))" : `min(${controller.height}px, calc(100dvh - ${anchor.top + 8}px))`,
      }}
      className={cn(
        "fixed z-50 max-w-[calc(100vw-1rem)] overflow-y-auto p-1.5 text-popover-foreground",
        app ? "animate-menu-in rounded-float border border-foreground/12 bg-menu text-ui font-normal shadow-xl" : "u-glass-popover rounded-float",
        className,
      )}
    >
      {children}
    </div>,
    document.body,
  );
}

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
}: {
  label: string;
  onClick: () => void;
  ariaLabel?: string;
  hint?: string;
  leading?: ReactNode;
  trailing?: ReactNode;
  role?: "menuitem" | "menuitemradio" | "menuitemcheckbox";
  checked?: boolean;
  destructive?: boolean;
  disabled?: boolean;
}) {
  const app = useLook() === "app";
  return (
    <Tip label={hint} side="right">
    <button
      type="button"
      role={role}
      aria-label={ariaLabel}
      aria-checked={role === "menuitem" ? undefined : !!checked}
      disabled={disabled}
      tabIndex={-1}
      onClick={onClick}
      className={cn(
        app
          ? "flex h-9 w-full items-center gap-2.5 rounded-app px-2.5 text-left text-ui outline-none transition-colors disabled:opacity-40 [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-3.75 [&_.lucide]:stroke-[1.6]"
          : "flex h-7 w-full items-center gap-2 rounded-md px-2 text-left text-ui transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-40",
        app
          ? destructive ? "text-destructive hover:bg-destructive/10 focus:bg-destructive/10" : "hover:bg-foreground/6 focus:bg-foreground/6"
          : destructive ? "text-destructive hover:bg-destructive/10" : "hover:bg-accent",
      )}
    >
      {leading}
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {trailing}
    </button>
    </Tip>
  );
}

export function MenuSeparator() {
  return useLook() === "app" ? <div role="separator" className="my-1 border-t border-foreground/10" /> : <div className="my-1 h-px bg-border" />;
}
