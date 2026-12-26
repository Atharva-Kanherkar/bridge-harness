/**
 * Clipboard → attachment extraction for the composer.
 *
 * Extracted from the paste handler so the interesting part — which clipboard
 * flavors become attachments — is unit-testable without synthesizing
 * ClipboardEvents. The handler owns the synchronous preventDefault; this
 * helper is only the mapping.
 */

import type { AttachedWindow } from "./appshots";
import { dataUriBytes, MAX_IMAGE_BYTES, MAX_IMAGE_EDGE, shrinkToFit, type ImageEncoder } from "./imageFit";

export { dataUriBytes, fittedSize, MAX_IMAGE_BYTES, MAX_IMAGE_EDGE, shrinkToFit, type ImageEncoder } from "./imageFit";

export interface ComposerAttachment {
  id: string;
  mediaType: string;
  /** Full `data:<mime>;base64,…` URI, ready to render and to send. Empty for an appshot with no picture. */
  dataUri: string;
  /** Set for an appshot: the window it came from and its text. */
  window?: AttachedWindow;
}

interface PasteFile {
  type: string;
  size?: number;
}

/** Image files hiding in clipboard items, in clipboard order. */
export function imageFilesFromClipboard(
  items: ArrayLike<{ kind: string; type: string; getAsFile: () => PasteFile | null }>,
): PasteFile[] {
  const files: PasteFile[] = [];
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    if (item.kind !== "file" || !item.type.startsWith("image/")) continue;
    const file = item.getAsFile();
    if (file) files.push(file);
  }
  return files;
}

/** A file's media type, as Bridge's wire type wants it. */
export function mediaTypeOf(file: PasteFile): string {
  return file.type || "application/octet-stream";
}

/** Media types every provider accepts inline; anything else is re-encoded. */
const SENDABLE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

function canvasEncoder(bitmap: ImageBitmap): ImageEncoder {
  return async (width, height, mediaType, quality) => {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Could not resize the pasted image");
    // JPEG has no alpha; transparent pixels would otherwise turn black.
    if (mediaType === "image/jpeg") {
      context.fillStyle = "#fff";
      context.fillRect(0, 0, width, height);
    }
    context.imageSmoothingQuality = "high";
    context.drawImage(bitmap, 0, 0, width, height);
    return canvas.toDataURL(mediaType, quality);
  };
}

/**
 * A pasted image as an attachment every provider accepts: kept as-is when it
 * already fits, otherwise resized and re-encoded. Without a decoder (tests,
 * an undecodable format) the original bytes pass through unchanged.
 */
export async function prepareImage(file: PasteFile): Promise<Pick<ComposerAttachment, "mediaType" | "dataUri">> {
  const mediaType = mediaTypeOf(file);
  const dataUri = await readAsDataUri(file);
  if (typeof createImageBitmap !== "function") return { mediaType, dataUri };
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file as Blob);
  } catch {
    return { mediaType, dataUri };
  }
  try {
    const fits = SENDABLE_TYPES.has(mediaType)
      && dataUriBytes(dataUri) <= MAX_IMAGE_BYTES
      && Math.max(bitmap.width, bitmap.height) <= MAX_IMAGE_EDGE;
    if (fits) return { mediaType, dataUri };
    return await shrinkToFit(bitmap.width, bitmap.height, mediaType, canvasEncoder(bitmap));
  } finally {
    bitmap.close();
  }
}

/** `File` → data URI, resolved once the bytes are in hand. */
export function readAsDataUri(file: PasteFile): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error ?? new Error("Could not read the pasted image"));
    reader.readAsDataURL(file as File);
  });
}
