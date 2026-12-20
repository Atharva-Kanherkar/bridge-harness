import { useCallback, useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";

export const ownsZoom = (): boolean => typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

export const ZOOM_STORAGE_KEY = "bridge.window.zoom";

export const ACTUAL_SIZE = 1;

export const ZOOM_STEPS: readonly number[] = [
  0.5, 0.67, 0.75, 0.8, 0.9, ACTUAL_SIZE, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4, 5,
];

export const WHEEL_RUNG_PX = 100;

export type ZoomDirection = 1 | -1;

type StorageReader = Pick<Storage, "getItem">;
type StorageWriter = Pick<Storage, "setItem">;

function rungIndex(level: number): number {
  if (!Number.isFinite(level)) return ZOOM_STEPS.indexOf(ACTUAL_SIZE);
  let best = 0;
  let bestDistance = Math.abs(ZOOM_STEPS[0] - level);
  for (let index = 1; index < ZOOM_STEPS.length; index += 1) {
    const distance = Math.abs(ZOOM_STEPS[index] - level);
    if (distance < bestDistance) {
      best = index;
      bestDistance = distance;
    }
  }
  return best;
}

export function snapZoom(level: number): number {
  return ZOOM_STEPS[rungIndex(level)];
}

export function stepZoom(level: number, rungs: number): number {
  if (!Number.isFinite(rungs) || rungs === 0) return snapZoom(level);
  const target = rungIndex(level) + Math.trunc(rungs);
  const clamped = Math.min(Math.max(target, 0), ZOOM_STEPS.length - 1);
  return ZOOM_STEPS[clamped];
}

export function zoomIn(level: number): number {
  return stepZoom(level, 1);
}

export function zoomOut(level: number): number {
  return stepZoom(level, -1);
}

export function zoomReset(): number {
  return ACTUAL_SIZE;
}

export function canZoom(level: number, direction: ZoomDirection): boolean {
  const next = rungIndex(level) + direction;
  return next >= 0 && next < ZOOM_STEPS.length;
}

export function chargeWheel(
  pending: number,
  deltaY: number,
  rungPx: number = WHEEL_RUNG_PX,
): { pending: number; rungs: number } {
  if (!Number.isFinite(deltaY) || rungPx <= 0) return { pending, rungs: 0 };
  const total = pending + deltaY;
  const whole = Math.trunc(total / rungPx);
  return { pending: total - whole * rungPx, rungs: whole === 0 ? 0 : -whole };
}

export function readZoom(storage: StorageReader = localStorage): number {
  try {
    const stored = storage.getItem(ZOOM_STORAGE_KEY);
    if (stored === null) return ACTUAL_SIZE;
    const parsed = Number.parseFloat(stored);
    if (!Number.isFinite(parsed)) return ACTUAL_SIZE;
    return snapZoom(parsed);
  } catch {
    return ACTUAL_SIZE;
  }
}

export function writeZoom(level: number, storage: StorageWriter = localStorage): void {
  try {
    storage.setItem(ZOOM_STORAGE_KEY, String(snapZoom(level)));
  } catch {
  }
}

export async function applyZoom(level: number): Promise<number> {
  const snapped = snapZoom(level);
  await invoke("plugin:webview|set_webview_zoom", { value: snapped });
  return snapped;
}

const ZOOM_CHANGED_EVENT = "bridge:window-zoom";

function announceZoom(level: number): void {
  window.dispatchEvent(new CustomEvent<number>(ZOOM_CHANGED_EVENT, { detail: level }));
}

export function appliedZoom(): number {
  return applied;
}

export function onZoomChange(listener: (level: number) => void): () => void {
  const handle = (event: Event) => listener((event as CustomEvent<number>).detail);
  window.addEventListener(ZOOM_CHANGED_EVENT, handle);
  return () => window.removeEventListener(ZOOM_CHANGED_EVENT, handle);
}

let desired: number | null = null;
let applied: number = ACTUAL_SIZE;
let queue: Promise<number> = Promise.resolve(ACTUAL_SIZE);

function desiredLevel(): number {
  if (desired === null) desired = readZoom();
  return desired;
}

export function setZoomLevel(next: number): Promise<number> {
  const snapped = snapZoom(next);
  desired = snapped;
  writeZoom(snapped);
  queue = queue
    .then(async () => {
      applied = await applyZoom(snapped);
      announceZoom(applied);
      return applied;
    })
    .catch(() => {
      desired = applied;
      writeZoom(applied);
      announceZoom(applied);
      return applied;
    });
  return queue;
}

export function nudgeZoom(direction: ZoomDirection): Promise<number> {
  return setZoomLevel(stepZoom(desiredLevel(), direction));
}

export function resetZoom(): Promise<number> {
  return setZoomLevel(zoomReset());
}

export function installZoom(): () => void {
  if (!ownsZoom()) return () => undefined;
  void setZoomLevel(readZoom());

  let pending = 0;
  const onWheel = (event: WheelEvent) => {
    if (!event.ctrlKey) return;
    event.preventDefault();
    const charged = chargeWheel(pending, event.deltaY);
    pending = charged.pending;
    if (charged.rungs === 0) return;
    void setZoomLevel(stepZoom(desiredLevel(), charged.rungs)).catch(() => {
      pending = 0;
    });
  };

  window.addEventListener("wheel", onWheel, { passive: false });
  return () => window.removeEventListener("wheel", onWheel);
}

export function useZoomLevel(): [number, (next: number) => void] {
  const [level, setLevel] = useState<number>(() => readZoom());

  useEffect(() => {
    const onChange = (event: Event) => {
      setLevel((event as CustomEvent<number>).detail);
    };
    window.addEventListener(ZOOM_CHANGED_EVENT, onChange);
    return () => window.removeEventListener(ZOOM_CHANGED_EVENT, onChange);
  }, []);

  const change = useCallback((next: number) => {
    setLevel(next);
    void setZoomLevel(next);
  }, []);

  return [level, change];
}
