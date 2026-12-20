import { shrinkToFit } from "../pasteAttachments";

export interface ExtractedVideoArtifacts {
  storyboardDataUri: string | null;
  thumbnailDataUri: string | null;
}

export function formatVideoDuration(seconds: number | null | undefined): string {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0) {
    return "0:00";
  }
  const whole = Math.max(0, Math.round(seconds));
  const mins = Math.floor(whole / 60);
  const secs = whole % 60;
  return `${mins}:${secs.toString().padStart(2, "0")}`;
}

export function formatVideoTimestamp(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00.0";
  const mins = Math.floor(seconds / 60);
  const secs = seconds - mins * 60;
  const padded = secs < 10 ? `0${secs.toFixed(1)}` : secs.toFixed(1);
  return `${mins}:${padded}`;
}

export function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Picks evenly distributed timestamps across a clip for a compact keyframe
 * storyboard (4 frames in 2x2 for short clips, 6 frames in 3x2 for longer ones).
 */
export function selectStoryboardTimestamps(durationSec: number): number[] {
  const safeDuration = Number.isFinite(durationSec) && durationSec > 0 ? durationSec : 0;
  if (safeDuration <= 0.4) return [0];
  const count = safeDuration >= 8 ? 6 : 4;
  const start = Math.min(0.15, safeDuration * 0.04);
  const end = Math.max(start, safeDuration - Math.min(0.2, safeDuration * 0.05));
  if (end <= start) return [start];
  const step = (end - start) / (count - 1);
  return Array.from({ length: count }, (_, idx) => Number((start + step * idx).toFixed(2)));
}

function waitForEvent(target: EventTarget, eventName: string, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = window.setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(`Timed out waiting for video ${eventName}`));
    }, timeoutMs);
    const onOk = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    const onErr = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(`Video failed while waiting for ${eventName}`));
    };
    const cleanup = () => {
      window.clearTimeout(timer);
      target.removeEventListener(eventName, onOk);
      target.removeEventListener("error", onErr);
    };
    target.addEventListener(eventName, onOk, { once: true });
    target.addEventListener("error", onErr, { once: true });
  });
}

async function seekVideo(video: HTMLVideoElement, timeSec: number): Promise<void> {
  const clamped = Math.max(0, Math.min(timeSec, Math.max(0, (video.duration || timeSec) - 0.02)));
  if (Math.abs(video.currentTime - clamped) < 0.02 && video.readyState >= 2) {
    return;
  }
  const seeked = waitForEvent(video, "seeked", 2500);
  video.currentTime = clamped;
  await seeked;
}

function createCanvas(width: number, height: number): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(width));
  canvas.height = Math.max(1, Math.round(height));
  return canvas;
}

/**
 * Extracts a lightweight JPEG thumbnail and a timestamped storyboard PNG from a
 * recorded video so agents can immediately inspect the motion sequence in chat.
 * Fails softly to nulls when video decoding is unavailable.
 */
export async function extractVideoArtifacts(
  blobUrl: string,
  durationHintSec: number,
): Promise<ExtractedVideoArtifacts> {
  if (typeof document === "undefined" || typeof window === "undefined") {
    return { storyboardDataUri: null, thumbnailDataUri: null };
  }

  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  video.preload = "auto";
  video.src = blobUrl;

  try {
    await waitForEvent(video, "loadeddata", 5000);
    const naturalWidth = video.videoWidth;
    const naturalHeight = video.videoHeight;
    if (naturalWidth <= 0 || naturalHeight <= 0) {
      return { storyboardDataUri: null, thumbnailDataUri: null };
    }

    const duration = Number.isFinite(video.duration) && video.duration > 0
      ? video.duration
      : Math.max(0.1, durationHintSec);
    const timestamps = selectStoryboardTimestamps(duration);
    const cols = timestamps.length >= 6 ? 3 : timestamps.length >= 2 ? 2 : 1;
    const rows = Math.ceil(timestamps.length / cols);

    const tileMaxWidth = cols === 3 ? 620 : 880;
    const tileScale = Math.min(1, tileMaxWidth / naturalWidth);
    const tileWidth = Math.max(1, Math.round(naturalWidth * tileScale));
    const tileHeight = Math.max(1, Math.round(naturalHeight * tileScale));
    const gap = 8;

    const sheet = createCanvas(
      cols * tileWidth + (cols + 1) * gap,
      rows * tileHeight + (rows + 1) * gap,
    );
    const sheetCtx = sheet.getContext("2d");
    if (!sheetCtx) {
      return { storyboardDataUri: null, thumbnailDataUri: null };
    }
    sheetCtx.fillStyle = "rgb(17, 19, 23)";
    sheetCtx.fillRect(0, 0, sheet.width, sheet.height);

    let thumbnailDataUri: string | null = null;

    for (let index = 0; index < timestamps.length; index += 1) {
      const ts = timestamps[index];
      try {
        await seekVideo(video, ts);
      } catch {
        // Draw whatever frame is currently decoded if a seek times out.
      }

      const col = index % cols;
      const row = Math.floor(index / cols);
      const dx = gap + col * (tileWidth + gap);
      const dy = gap + row * (tileHeight + gap);
      sheetCtx.drawImage(video, dx, dy, tileWidth, tileHeight);

      if (index === 0) {
        const thumbScale = Math.min(1, 420 / naturalWidth);
        const thumbCanvas = createCanvas(
          Math.max(1, Math.round(naturalWidth * thumbScale)),
          Math.max(1, Math.round(naturalHeight * thumbScale)),
        );
        const thumbCtx = thumbCanvas.getContext("2d");
        if (thumbCtx) {
          thumbCtx.drawImage(video, 0, 0, thumbCanvas.width, thumbCanvas.height);
          thumbnailDataUri = thumbCanvas.toDataURL("image/jpeg", 0.78);
        }
      }

      // Timestamp badge in the top-left of each tile.
      const label = formatVideoTimestamp(ts);
      sheetCtx.save();
      sheetCtx.font = "600 13px ui-monospace, SFMono-Regular, Menlo, monospace";
      const metrics = sheetCtx.measureText(label);
      const badgeW = Math.ceil(metrics.width) + 12;
      const badgeH = 22;
      sheetCtx.fillStyle = "rgba(15, 17, 21, 0.82)";
      sheetCtx.fillRect(dx + 8, dy + 8, badgeW, badgeH);
      sheetCtx.fillStyle = "rgb(244, 245, 247)";
      sheetCtx.textBaseline = "middle";
      sheetCtx.fillText(label, dx + 14, dy + 8 + badgeH / 2);
      sheetCtx.restore();
    }

    const fitted = await shrinkToFit(sheet.width, sheet.height, "image/png", async (w, h, type, quality) => {
      if (w === sheet.width && h === sheet.height) {
        return sheet.toDataURL(type, quality);
      }
      const scaled = createCanvas(w, h);
      const ctx = scaled.getContext("2d");
      if (!ctx) return sheet.toDataURL(type, quality);
      ctx.drawImage(sheet, 0, 0, w, h);
      return scaled.toDataURL(type, quality);
    });

    return {
      storyboardDataUri: fitted.dataUri,
      thumbnailDataUri,
    };
  } catch {
    return { storyboardDataUri: null, thumbnailDataUri: null };
  } finally {
    video.pause();
    video.removeAttribute("src");
    video.load();
  }
}
