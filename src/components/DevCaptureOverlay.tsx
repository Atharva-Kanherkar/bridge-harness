import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Crosshair, Maximize2, MessageSquare, Save, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { friendlyError } from "@/errors";
import { modKey } from "@/lib/platform";
import { composeCaptureImages } from "@/devCapture/canvasCompose";
import { describeElement, elementUnderCapturePoint, inspectRegionContext } from "@/devCapture/domInspect";
import type { AppStateContext, CaptureRegion, ElementContext, SaveDevCapturePayload } from "@/devCapture/types";

interface DevCaptureOverlayProps {
  snapshotDataUri: string;
  appState: AppStateContext;
  onCancel: () => void;
  onComplete: (payload: SaveDevCapturePayload, mode: "inbox" | "discuss") => Promise<void>;
}

interface BoxRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

const MIN_DRAG_PX = 8;
const CARD_WIDTH = 340;
const CARD_ESTIMATED_HEIGHT = 230;
const CARD_MARGIN = 12;

function clampCardPosition(
  region: BoxRect,
  viewportWidth: number,
  viewportHeight: number,
): { left: number; top: number } {
  const spaceRight = viewportWidth - (region.x + region.width);
  const spaceLeft = region.x;
  let left: number;
  if (spaceRight >= CARD_WIDTH + CARD_MARGIN * 2) {
    left = region.x + region.width + CARD_MARGIN;
  } else if (spaceLeft >= CARD_WIDTH + CARD_MARGIN * 2) {
    left = region.x - CARD_WIDTH - CARD_MARGIN;
  } else {
    left = Math.min(
      Math.max(CARD_MARGIN, region.x + region.width / 2 - CARD_WIDTH / 2),
      Math.max(CARD_MARGIN, viewportWidth - CARD_WIDTH - CARD_MARGIN),
    );
  }

  let top = region.y;
  if (top + CARD_ESTIMATED_HEIGHT + CARD_MARGIN > viewportHeight) {
    top = Math.max(CARD_MARGIN, viewportHeight - CARD_ESTIMATED_HEIGHT - CARD_MARGIN);
  }
  if (top < 56) top = 56;
  return { left: Math.round(left), top: Math.round(top) };
}

function normalizeDrag(startX: number, startY: number, endX: number, endY: number): BoxRect {
  const x = Math.min(startX, endX);
  const y = Math.min(startY, endY);
  return {
    x,
    y,
    width: Math.abs(endX - startX),
    height: Math.abs(endY - startY),
  };
}

function summarizeTarget(element: ElementContext | null): string | null {
  if (!element) return null;
  const primary = element.componentStack.length > 0
    ? element.componentStack.slice(-2).join(" › ")
    : element.selector;
  return element.sourceLocation ? `${primary} · ${element.sourceLocation}` : primary;
}

export function DevCaptureOverlay({
  snapshotDataUri,
  appState,
  onCancel,
  onComplete,
}: DevCaptureOverlayProps) {
  const viewportWidth = typeof window !== "undefined" ? window.innerWidth : appState.windowWidth;
  const viewportHeight = typeof window !== "undefined" ? window.innerHeight : appState.windowHeight;

  const [hovered, setHovered] = useState<ElementContext | null>(null);
  const [dragOrigin, setDragOrigin] = useState<{ x: number; y: number } | null>(null);
  const [dragBox, setDragBox] = useState<BoxRect | null>(null);
  const [selectedBox, setSelectedBox] = useState<BoxRect | null>(null);
  const [selectedElement, setSelectedElement] = useState<ElementContext | null>(null);
  const [note, setNote] = useState("");
  const [savingMode, setSavingMode] = useState<"inbox" | "discuss" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (selectedBox) {
      const id = window.requestAnimationFrame(() => textareaRef.current?.focus());
      return () => window.cancelAnimationFrame(id);
    }
  }, [selectedBox]);

  const clearSelection = useCallback(() => {
    setSelectedBox(null);
    setSelectedElement(null);
    setError(null);
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      if (savingMode) return;
      if (selectedBox) clearSelection();
      else onCancel();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [clearSelection, onCancel, savingMode, selectedBox]);

  const handlePointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    if (selectedBox) return;
    if (dragOrigin) {
      setDragBox(normalizeDrag(dragOrigin.x, dragOrigin.y, event.clientX, event.clientY));
      return;
    }
    const target = elementUnderCapturePoint(event.clientX, event.clientY);
    setHovered(target ? describeElement(target) : null);
  };

  const handlePointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || selectedBox) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    setDragOrigin({ x: event.clientX, y: event.clientY });
    setDragBox({ x: event.clientX, y: event.clientY, width: 0, height: 0 });
  };

  const handlePointerUp = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!dragOrigin) return;
    const box = normalizeDrag(dragOrigin.x, dragOrigin.y, event.clientX, event.clientY);
    setDragOrigin(null);
    setDragBox(null);

    if (box.width >= MIN_DRAG_PX && box.height >= MIN_DRAG_PX) {
      const region: CaptureRegion = {
        ...box,
        viewportWidth,
        viewportHeight,
      };
      setSelectedBox(box);
      setSelectedElement(inspectRegionContext(region));
      return;
    }

    const target = elementUnderCapturePoint(event.clientX, event.clientY);
    if (target) {
      const ctx = describeElement(target);
      const rect = ctx.rect.width >= 4 && ctx.rect.height >= 4
        ? ctx.rect
        : { x: Math.max(0, event.clientX - 24), y: Math.max(0, event.clientY - 24), width: 48, height: 48 };
      setSelectedBox(rect);
      setSelectedElement(ctx);
    } else {
      setSelectedBox({
        x: Math.max(0, event.clientX - 40),
        y: Math.max(0, event.clientY - 24),
        width: 80,
        height: 48,
      });
      setSelectedElement(null);
    }
  };

  const selectFullWindow = () => {
    setSelectedBox({ x: 0, y: 0, width: viewportWidth, height: viewportHeight });
    setSelectedElement(null);
    setHovered(null);
    setError(null);
  };

  const submitCapture = async (mode: "inbox" | "discuss") => {
    if (!selectedBox || savingMode) return;
    setSavingMode(mode);
    setError(null);
    try {
      const region: CaptureRegion = {
        x: Math.round(selectedBox.x),
        y: Math.round(selectedBox.y),
        width: Math.round(selectedBox.width),
        height: Math.round(selectedBox.height),
        viewportWidth,
        viewportHeight,
      };
      const composed = await composeCaptureImages(snapshotDataUri, region);
      const payload: SaveDevCapturePayload = {
        note: note.trim(),
        status: mode === "discuss" ? "discussing" : "inbox",
        region,
        element: selectedElement,
        appState,
        annotatedDataUri: composed.annotatedDataUri,
        cropDataUri: composed.cropDataUri,
        thumbnailDataUri: composed.thumbnailDataUri,
      };
      await onComplete(payload, mode);
    } catch (err) {
      setError(friendlyError(err, "Couldn't save the capture."));
      setSavingMode(null);
    }
  };

  const cardPos = useMemo(
    () => (selectedBox ? clampCardPosition(selectedBox, viewportWidth, viewportHeight) : null),
    [selectedBox, viewportHeight, viewportWidth],
  );
  const targetLabel = summarizeTarget(selectedElement ?? hovered);

  return (
    <div
      data-dev-capture-ui=""
      role="dialog"
      aria-modal="true"
      aria-label="Dev capture annotation"
      className="fixed inset-0 z-50 select-none overflow-hidden bg-background"
    >
      {/* Frozen native screenshot so popovers and hover states never vanish while annotating. */}
      <img
        src={snapshotDataUri}
        alt="Captured Bridge window"
        draggable={false}
        className="pointer-events-none block h-full w-full object-fill"
      />

      {/* Interactive selection surface */}
      <div
        data-dev-capture-ui=""
        onPointerMove={handlePointerMove}
        onPointerDown={handlePointerDown}
        onPointerUp={handlePointerUp}
        className={selectedBox ? "fixed inset-0 bg-background/25" : "fixed inset-0 cursor-crosshair bg-background/10"}
      />

      {/* Top instruction HUD */}
      <div
        data-dev-capture-ui=""
        className="u-overlay-strong fixed top-3 left-1/2 z-20 flex -translate-x-1/2 items-center gap-2 rounded-float border border-border px-2.5 py-1.5 shadow-float"
      >
        <Crosshair size={14} className="shrink-0 text-destructive" aria-hidden="true" />
        <span className="text-meta text-foreground">
          {selectedBox ? "Add a note for this capture" : "Click an element or drag a region"}
        </span>
        {!selectedBox && (
          <Button variant="secondary" size="compact" onClick={selectFullWindow}>
            <Maximize2 size={13} aria-hidden="true" />
            Full window
          </Button>
        )}
        {selectedBox && (
          <Button variant="ghost" size="compact" onClick={clearSelection} disabled={!!savingMode}>
            Reselect
          </Button>
        )}
        <Button variant="ghost" size="icon-compact" onClick={onCancel} disabled={!!savingMode} tooltip="Cancel (Esc)">
          <X size={14} aria-hidden="true" />
        </Button>
      </div>

      {/* Hover highlight */}
      {!selectedBox && !dragBox && hovered && hovered.rect.width > 0 && hovered.rect.height > 0 && (
        <div
          data-dev-capture-ui=""
          style={{
            left: hovered.rect.x,
            top: hovered.rect.y,
            width: hovered.rect.width,
            height: hovered.rect.height,
          }}
          className="pointer-events-none fixed z-10 rounded-sm border-2 border-info bg-info/10"
        >
          {targetLabel && (
            <div className="u-overlay-strong absolute -top-6 left-0 max-w-[340px] truncate rounded-sm border border-border px-1.5 py-0.5 font-mono text-micro text-foreground shadow-sm">
              {targetLabel}
            </div>
          )}
        </div>
      )}

      {/* Active drag box */}
      {dragBox && dragBox.width > 2 && dragBox.height > 2 && (
        <div
          data-dev-capture-ui=""
          style={{
            left: dragBox.x,
            top: dragBox.y,
            width: dragBox.width,
            height: dragBox.height,
          }}
          className="pointer-events-none fixed z-10 rounded-sm border-2 border-destructive bg-destructive/10"
        />
      )}

      {/* Selected bounding box */}
      {selectedBox && (
        <div
          data-dev-capture-ui=""
          style={{
            left: selectedBox.x,
            top: selectedBox.y,
            width: selectedBox.width,
            height: selectedBox.height,
          }}
          className="pointer-events-none fixed z-10 rounded-sm border-2 border-destructive bg-destructive/8"
        />
      )}

      {/* Anchored inline note composer */}
      {selectedBox && cardPos && (
        <div
          data-dev-capture-ui=""
          style={{ left: cardPos.left, top: cardPos.top, width: CARD_WIDTH }}
          className="u-overlay-strong fixed z-30 flex flex-col gap-2.5 rounded-float border border-border p-3 shadow-float"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="truncate font-mono text-caption text-muted-foreground">
              {targetLabel ?? `Region ${Math.round(selectedBox.width)}×${Math.round(selectedBox.height)}`}
            </span>
            <span className="shrink-0 text-micro text-muted-foreground">
              {appState.view}
            </span>
          </div>

          <Textarea
            ref={textareaRef}
            size="sm"
            rows={3}
            value={note}
            disabled={!!savingMode}
            onChange={event => setNote(event.target.value)}
            onKeyDown={event => {
              if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                event.preventDefault();
                void submitCapture("discuss");
              } else if (event.key === "Enter" && !event.shiftKey) {
                event.preventDefault();
                void submitCapture("inbox");
              }
            }}
            placeholder={`What looks wrong or should change? (Enter saves to inbox, ${modKey("Enter")} discusses now)`}
          />

          {error && (
            <p className="text-caption text-destructive">{error}</p>
          )}

          <div className="flex items-center justify-between gap-2">
            <span className="text-micro text-muted-foreground">
              ↵ Inbox · {modKey("↵")} Discuss
            </span>
            <div className="flex items-center gap-1.5">
              <Button
                variant="outline"
                size="compact"
                loading={savingMode === "inbox"}
                disabled={!!savingMode}
                onClick={() => void submitCapture("inbox")}
              >
                <Save size={13} aria-hidden="true" />
                Save
              </Button>
              <Button
                variant="default"
                size="compact"
                loading={savingMode === "discuss"}
                disabled={!!savingMode}
                onClick={() => void submitCapture("discuss")}
              >
                <MessageSquare size={13} aria-hidden="true" />
                Discuss
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
