import { shrinkToFit } from "../pasteAttachments";
import type { CaptureRegion } from "./types";

export interface ComposedCaptureImages {
  annotatedDataUri: string;
  cropDataUri: string | null;
  thumbnailDataUri: string;
}

function loadImage(dataUri: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("Could not decode captured window image"));
    img.src = dataUri;
  });
}

function resolveHighlightStroke(): string {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return "rgb(220, 60, 60)";
  }
  const value = getComputedStyle(document.documentElement).getPropertyValue("--destructive").trim();
  return value || "rgb(220, 60, 60)";
}

function isNearFullViewport(region: CaptureRegion): boolean {
  if (region.viewportWidth <= 0 || region.viewportHeight <= 0) return true;
  const widthRatio = region.width / region.viewportWidth;
  const heightRatio = region.height / region.viewportHeight;
  return widthRatio >= 0.92 && heightRatio >= 0.92;
}

function createCanvas(width: number, height: number): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(width));
  canvas.height = Math.max(1, Math.round(height));
  return canvas;
}

async function encodeScaledCanvas(
  source: HTMLCanvasElement,
  mediaType: "image/png" | "image/jpeg" = "image/png",
): Promise<string> {
  const result = await shrinkToFit(source.width, source.height, mediaType, async (w, h, type, quality) => {
    if (w === source.width && h === source.height) {
      return source.toDataURL(type, quality);
    }
    const scaled = createCanvas(w, h);
    const ctx = scaled.getContext("2d");
    if (!ctx) return source.toDataURL(type, quality);
    ctx.drawImage(source, 0, 0, w, h);
    return scaled.toDataURL(type, quality);
  });
  return result.dataUri;
}

/**
 * Composites the selected bounding box onto the captured window screenshot and
 * derives a tight contextual crop plus a lightweight inbox thumbnail.
 */
export async function composeCaptureImages(
  snapshotDataUri: string,
  region: CaptureRegion,
): Promise<ComposedCaptureImages> {
  const img = await loadImage(snapshotDataUri);
  const scaleX = region.viewportWidth > 0 ? img.naturalWidth / region.viewportWidth : 1;
  const scaleY = region.viewportHeight > 0 ? img.naturalHeight / region.viewportHeight : 1;
  const strokeColor = resolveHighlightStroke();

  const fullCanvas = createCanvas(img.naturalWidth, img.naturalHeight);
  const fullCtx = fullCanvas.getContext("2d");
  if (!fullCtx) throw new Error("Canvas 2D context unavailable");
  fullCtx.drawImage(img, 0, 0);

  const rx = Math.max(0, Math.round(region.x * scaleX));
  const ry = Math.max(0, Math.round(region.y * scaleY));
  const rw = Math.max(2, Math.round(region.width * scaleX));
  const rh = Math.max(2, Math.round(region.height * scaleY));

  const nearFull = isNearFullViewport(region);
  if (!nearFull) {
    const lineWidth = Math.max(3, Math.round(2.5 * Math.max(scaleX, scaleY)));
    const pad = Math.round(lineWidth / 2);
    // Subtle outer halo so the highlight stays crisp on both dark and light chrome.
    fullCtx.save();
    fullCtx.strokeStyle = "rgba(0, 0, 0, 0.45)";
    fullCtx.lineWidth = lineWidth + 2;
    fullCtx.strokeRect(rx - pad, ry - pad, rw + pad * 2, rh + pad * 2);

    fullCtx.strokeStyle = strokeColor;
    fullCtx.lineWidth = lineWidth;
    fullCtx.strokeRect(rx - pad, ry - pad, rw + pad * 2, rh + pad * 2);
    fullCtx.restore();
  }

  const annotatedDataUri = await encodeScaledCanvas(fullCanvas, "image/png");

  let cropDataUri: string | null = null;
  if (!nearFull) {
    const contextPadX = Math.round(48 * scaleX);
    const contextPadY = Math.round(48 * scaleY);
    const cx = Math.max(0, rx - contextPadX);
    const cy = Math.max(0, ry - contextPadY);
    const cw = Math.min(img.naturalWidth - cx, rw + contextPadX * 2);
    const ch = Math.min(img.naturalHeight - cy, rh + contextPadY * 2);

    if (cw > 8 && ch > 8) {
      const cropCanvas = createCanvas(cw, ch);
      const cropCtx = cropCanvas.getContext("2d");
      if (cropCtx) {
        cropCtx.drawImage(fullCanvas, cx, cy, cw, ch, 0, 0, cw, ch);
        cropDataUri = await encodeScaledCanvas(cropCanvas, "image/png");
      }
    }
  }

  const thumbMaxWidth = 420;
  const thumbScale = Math.min(1, thumbMaxWidth / fullCanvas.width);
  const thumbCanvas = createCanvas(
    Math.max(1, Math.round(fullCanvas.width * thumbScale)),
    Math.max(1, Math.round(fullCanvas.height * thumbScale)),
  );
  const thumbCtx = thumbCanvas.getContext("2d");
  if (!thumbCtx) throw new Error("Canvas 2D context unavailable");
  thumbCtx.drawImage(fullCanvas, 0, 0, thumbCanvas.width, thumbCanvas.height);
  const thumbnailDataUri = thumbCanvas.toDataURL("image/jpeg", 0.78);

  return {
    annotatedDataUri,
    cropDataUri,
    thumbnailDataUri,
  };
}
