import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Settings2 } from "lucide-react";
import { bridgeApi } from "../api";
import { friendlyError } from "../errors";
import { defaultsFromSettings, settingSourceLabel } from "../chatDefaults";
import type { ActiveTurnInput, ResolvedChatSettings } from "../protocol/generated/protocol";
import { Button } from "@/components/ui/button";
import { RowButton } from "@/components/ui/row";
import { Segmented } from "@/components/ui/segmented";

const VIEWPORT_MARGIN = 8;
const PANEL_GAP = 8;
const PANEL_WIDTH = 320;
const FALLBACK_PANEL_HEIGHT = 240;

export type ChatOptionsLayout = {
  left: number;
  width: number;
  side: "up" | "down";
  top?: number;
  bottom?: number;
  maxHeight: number;
};

/**
 * Computes fixed viewport coordinates for the portalled chat settings dialog.
 * Width is always derived from the viewport (never a stale shrunken offsetWidth)
 * so resizing narrow -> wide cleanly restores the full width.
 */
export function computeChatOptionsLayout(
  rect: Pick<DOMRectReadOnly, "top" | "bottom" | "left" | "right" | "width" | "height">,
  viewport: { width: number; height: number },
  panelHeight = FALLBACK_PANEL_HEIGHT,
): ChatOptionsLayout | null {
  if (rect.width === 0 && rect.height === 0) return null;
  const width = Math.min(PANEL_WIDTH, Math.max(0, viewport.width - 2 * VIEWPORT_MARGIN));
  const maxLeft = Math.max(VIEWPORT_MARGIN, viewport.width - width - VIEWPORT_MARGIN);
  const left = Math.max(VIEWPORT_MARGIN, Math.min(rect.left, maxLeft));
  const above = Math.max(0, rect.top - VIEWPORT_MARGIN - PANEL_GAP);
  const below = Math.max(0, viewport.height - rect.bottom - VIEWPORT_MARGIN - PANEL_GAP);
  const neededHeight = panelHeight > 0 ? panelHeight : FALLBACK_PANEL_HEIGHT;
  const side: "up" | "down" = above < neededHeight && below > above ? "down" : "up";
  if (side === "up") {
    const bottom = Math.min(
      Math.max(VIEWPORT_MARGIN, viewport.height - VIEWPORT_MARGIN),
      Math.max(VIEWPORT_MARGIN, viewport.height - rect.top + PANEL_GAP),
    );
    return { left, width, side, bottom, maxHeight: above };
  }
  const top = Math.min(
    Math.max(VIEWPORT_MARGIN, viewport.height - VIEWPORT_MARGIN),
    Math.max(VIEWPORT_MARGIN, rect.bottom + PANEL_GAP),
  );
  return { left, width, side, top, maxHeight: below };
}

function sameLayout(a: ChatOptionsLayout | null, b: ChatOptionsLayout | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.left === b.left
    && a.width === b.width
    && a.side === b.side
    && a.top === b.top
    && a.bottom === b.bottom
    && a.maxHeight === b.maxHeight;
}

export function ChatOptionsControl({ settings, disabled, onInputChange, onContinue, onOpenDefaults }: {
  settings?: ResolvedChatSettings; disabled?: boolean; onInputChange: (value: ActiveTurnInput) => void; onContinue?: () => void; onOpenDefaults: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string>();
  const [open, setOpen] = useState(false);
  const [fit, setFit] = useState<ChatOptionsLayout | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  const close = useCallback((restoreFocus = false) => {
    setOpen(false);
    setFit(null);
    if (restoreFocus) triggerRef.current?.focus();
  }, []);

  const measure = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const vv = window.visualViewport;
    const viewport = {
      width: vv ? Math.min(window.innerWidth, vv.width) : window.innerWidth,
      height: vv ? Math.min(window.innerHeight, vv.height) : window.innerHeight,
    };
    const panelHeight = panelRef.current?.scrollHeight || panelRef.current?.offsetHeight || FALLBACK_PANEL_HEIGHT;
    const next = computeChatOptionsLayout(rect, viewport, panelHeight);
    setFit(prev => (sameLayout(prev, next) ? prev : next));
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    measure();
    const trigger = triggerRef.current;
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    if (observer && trigger) {
      observer.observe(trigger);
      for (let parent = trigger.parentElement; parent; parent = parent.parentElement) {
        observer.observe(parent);
      }
    }
    if (observer && panelRef.current) observer.observe(panelRef.current);
    const onScroll = (event: Event) => {
      if (panelRef.current?.contains(event.target as Node)) return;
      measure();
    };
    window.addEventListener("resize", measure);
    window.addEventListener("scroll", onScroll, true);
    const vv = window.visualViewport;
    vv?.addEventListener("resize", measure);
    vv?.addEventListener("scroll", measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", measure);
      window.removeEventListener("scroll", onScroll, true);
      vv?.removeEventListener("resize", measure);
      vv?.removeEventListener("scroll", measure);
    };
  }, [open, measure, notice, settings]);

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
        close(true);
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open, close]);

  const save = async (projectId: string | null) => {
    if (!settings) return;
    setBusy(true); setNotice(undefined);
    try {
      const view = await bridgeApi.getChatDefaults(projectId);
      await bridgeApi.saveChatDefaults({ projectId, expectedRevision: (projectId ? view.project : view.application)?.revision ?? 0, defaults: defaultsFromSettings(settings) });
      setNotice(projectId ? "Saved for future chats in this project" : "Saved for future chats");
    } catch (error) { setNotice(friendlyError(error, "Couldn't save these settings as defaults.")); }
    finally { setBusy(false); }
  };

  return <>
    <Button
      ref={triggerRef}
      variant="ghost"
      size="icon"
      aria-label="Chat settings"
      tooltip="Chat settings"
      aria-haspopup="dialog"
      aria-expanded={open}
      onClick={() => {
        if (open) close();
        else setOpen(true);
      }}
    >
      <Settings2 size={14} aria-hidden="true" />
    </Button>
    {open && typeof document !== "undefined" && createPortal(
      <div
        ref={panelRef}
        role="dialog"
        aria-label="Chat settings"
        data-side={fit?.side ?? "up"}
        className="u-glass-popover fixed z-50 flex w-80 max-w-[calc(100vw-1rem)] flex-col overflow-x-hidden overflow-y-auto rounded-float p-1.5 text-ui text-popover-foreground"
        style={fit ? {
          left: fit.left,
          width: fit.width,
          top: fit.top,
          bottom: fit.bottom,
          maxHeight: fit.maxHeight,
        } : { left: VIEWPORT_MARGIN, top: VIEWPORT_MARGIN }}
      >
        <div className="flex flex-col gap-1.5 px-2 pb-2 pt-1.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="min-w-0 truncate">While running</span>
            <Segmented label="Chat input while running" disabled={disabled || busy || !settings} value={settings?.activeTurnInput ?? "steer"} options={[{ value: "steer", label: "Steer" }, { value: "queue", label: "Queue" }]} onChange={onInputChange} />
          </div>
          {settings && <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
            <dt>Model</dt><dd className="min-w-0 truncate text-right">{settingSourceLabel(settings.sources.model)}</dd>
            <dt>Access</dt><dd className="min-w-0 truncate text-right">{settingSourceLabel(settings.sources.access)}</dd>
          </dl>}
        </div>
        <div className="my-1 h-px bg-border" />
        {onContinue && <RowButton onClick={() => { close(); onContinue(); }}>Change agent or mode in a continuation…</RowButton>}
        {settings?.projectId && <RowButton disabled={disabled || busy} onClick={() => void save(settings.projectId!)}>Save as this project's defaults</RowButton>}
        <RowButton disabled={disabled || busy || !settings} onClick={() => void save(null)}>Save as application defaults</RowButton>
        <RowButton onClick={() => { close(); onOpenDefaults(); }}>Edit new chat defaults…</RowButton>
        {notice && <p role="status" className="break-words px-2 pb-1 pt-1.5 text-xs text-muted-foreground">{notice}</p>}
      </div>,
      document.body,
    )}
  </>;
}
