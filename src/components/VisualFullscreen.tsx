import { useState, type ReactNode } from "react";
import { Dialog, DialogPopup } from "@/components/ui/dialog";
import { Maximize2, Minimize2, Minus, Plus } from "lucide-react";
import { BlockAction } from "@/components/ui/block-action";
import { Tip } from "@/components/ui/tooltip";

export const ZOOM_MIN = 50;
export const ZOOM_MAX = 300;
export const ZOOM_STEP = 25;
export const ZOOM_DEFAULT = 100;

export function nextZoom(current: number, direction: "in" | "out"): number {
  const delta = direction === "in" ? ZOOM_STEP : -ZOOM_STEP;
  return Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, current + delta));
}

export function ExpandButton({ onClick }: { onClick: () => void }) {
  return (
    <Tip label="Fullscreen"><BlockAction
      floating
      onClick={onClick}
      aria-label="Fullscreen"
    >
      <Maximize2 size={12} aria-hidden="true" />
      Expand
    </BlockAction></Tip>
  );
}

export interface VisualFullscreenProps {
  open: boolean;
  onClose: () => void;
  label: string;
  children: ReactNode;
}

export function VisualFullscreen({ open, onClose, label, children }: VisualFullscreenProps) {
  const [zoom, setZoom] = useState(ZOOM_DEFAULT);

  const close = () => {
    setZoom(ZOOM_DEFAULT);
    onClose();
  };

  if (!open) return null;

  return (
    <Dialog open onOpenChange={next => { if (!next) close(); }}>
      <DialogPopup
        showCloseButton={false}
        aria-label={`${label} fullscreen`}
        className="h-[86dvh] w-[calc(100vw-4rem)] max-w-[calc(100vw-4rem)] overflow-hidden"
      >
        <div className="code-block-header">
          <span className="code-block-lang">{label}</span>
          <div className="flex items-center gap-0.5">
            <Tip label="Zoom out"><BlockAction
              onClick={() => setZoom(current => nextZoom(current, "out"))}
              disabled={zoom <= ZOOM_MIN}
              aria-label="Zoom out"
            >
              <Minus size={12} aria-hidden="true" />
            </BlockAction></Tip>
            <span className="min-w-[3.4em] text-center text-caption tabular-nums text-muted-foreground" aria-live="polite">
              {zoom}%
            </span>
            <Tip label="Zoom in"><BlockAction
              onClick={() => setZoom(current => nextZoom(current, "in"))}
              disabled={zoom >= ZOOM_MAX}
              aria-label="Zoom in"
            >
              <Plus size={12} aria-hidden="true" />
            </BlockAction></Tip>
            <Tip label="Exit fullscreen" shortcut="Esc"><BlockAction
              onClick={close}
              aria-label="Exit fullscreen"
            >
              <Minimize2 size={12} aria-hidden="true" />
              Close
            </BlockAction></Tip>
          </div>
        </div>
        <div className="flex-1 overflow-auto bg-background p-5">
          <div className="visual-fullscreen-canvas mx-auto" style={{ width: `${zoom}%` }}>
            {children}
          </div>
        </div>
      </DialogPopup>
    </Dialog>
  );
}
