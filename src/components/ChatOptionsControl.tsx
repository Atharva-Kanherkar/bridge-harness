import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Settings2 } from "lucide-react";
import { bridgeApi } from "../api";
import { friendlyError } from "../errors";
import { defaultsFromSettings, settingSourceLabel } from "../chatDefaults";
import type { ActiveTurnInput, ResolvedChatSettings } from "../protocol/generated/protocol";
import { cn } from "@/lib/utils";
import { RowButton } from "@/components/ui/row";
import { Segmented } from "@/components/ui/segmented";

const VIEWPORT_MARGIN = 8;
const PANEL_WIDTH = 320;

export function ChatOptionsControl({ settings, disabled, onInputChange, onContinue, onOpenDefaults }: {
  settings?: ResolvedChatSettings; disabled?: boolean; onInputChange: (value: ActiveTurnInput) => void; onContinue?: () => void; onOpenDefaults: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string>();
  const [open, setOpen] = useState(false);
  const [fit, setFit] = useState<{ leftOffset: number; side: "up" | "down"; maxHeight: number } | null>(null);
  const detailsRef = useRef<HTMLDetailsElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  const measure = useCallback(() => {
    const details = detailsRef.current;
    if (!details) return;
    const rect = details.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) { setFit(null); return; }
    const panelWidth = Math.min(panelRef.current?.offsetWidth || PANEL_WIDTH, Math.max(0, window.innerWidth - 2 * VIEWPORT_MARGIN));
    const clampedLeft = Math.max(VIEWPORT_MARGIN, Math.min(rect.right - panelWidth, window.innerWidth - panelWidth - VIEWPORT_MARGIN));
    const above = Math.max(0, rect.top - VIEWPORT_MARGIN - 8);
    const below = Math.max(0, window.innerHeight - rect.bottom - VIEWPORT_MARGIN - 8);
    const panelHeight = panelRef.current?.offsetHeight || 240;
    const side: "up" | "down" = above < panelHeight && below > above ? "down" : "up";
    setFit({
      leftOffset: clampedLeft - rect.left,
      side,
      maxHeight: side === "up" ? above : below,
    });
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [open, measure]);

  useEffect(() => {
    if (!open) return;
    const close = () => {
      if (detailsRef.current) detailsRef.current.open = false;
      setOpen(false);
    };
    const onPointerDown = (event: Event) => {
      if (detailsRef.current?.contains(event.target as Node)) return;
      close();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") { event.preventDefault(); close(); }
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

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
  const side = fit?.side ?? "up";
  return <details
    ref={detailsRef}
    className="relative shrink-0"
    onToggle={event => {
      const next = event.currentTarget.open;
      setOpen(next);
      if (!next) setFit(null);
    }}
  >
    <summary aria-label="Chat settings" className="flex h-8 cursor-pointer list-none items-center gap-1 rounded-md px-2 text-xs text-muted-foreground hover:bg-accent"><Settings2 size={14} aria-hidden="true" /><span className="sr-only">Chat settings</span></summary>
    <div
      ref={panelRef}
      className={cn(
        "u-glass-popover absolute z-30 flex w-80 max-w-[calc(100vw-1rem)] flex-col overflow-y-auto rounded-float border border-border p-1.5 text-ui",
        side === "down" ? "top-full mt-2" : "bottom-full mb-2",
        fit ? "left-0" : "right-0",
      )}
      style={fit ? { left: fit.leftOffset, maxHeight: fit.maxHeight } : undefined}
    >
      <div className="flex flex-col gap-1.5 px-2 pb-2 pt-1.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="min-w-0 truncate">While running</span>
          <Segmented label="Chat input while running" disabled={disabled || busy || !settings} value={settings?.activeTurnInput ?? "steer"} options={[{ value: "steer", label: "Steer" }, { value: "queue", label: "Queue" }]} onChange={onInputChange} />
        </div>
        {settings && <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
          <dt>Model</dt><dd className="min-w-0 truncate text-right">{settingSourceLabel(settings.sources.model)}</dd>
          <dt>Access</dt><dd className="min-w-0 truncate text-right">{settingSourceLabel(settings.sources.access)}</dd>
        </dl>}
      </div>
      <div className="my-1 h-px bg-border" />
      {onContinue && <RowButton onClick={onContinue}>Change agent or mode in a continuation…</RowButton>}
      {settings?.projectId && <RowButton disabled={disabled || busy} onClick={() => void save(settings.projectId!)}>Save as this project's defaults</RowButton>}
      <RowButton disabled={disabled || busy || !settings} onClick={() => void save(null)}>Save as application defaults</RowButton>
      <RowButton onClick={onOpenDefaults}>Edit new chat defaults…</RowButton>
      {notice && <p role="status" className="px-2 pb-1 pt-1.5 text-xs text-muted-foreground">{notice}</p>}
    </div>
  </details>;
}
