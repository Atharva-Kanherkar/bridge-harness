// How far an attached image is shrunk before it is sent. Pure, so the desktop
// and the phone keep the same limits; each brings its own encoder.

/**
 * Longest edge an attached image keeps. Claude refuses edges over 2000 px once
 * a request carries many images, and every provider downscales past roughly
 * that anyway, so nothing a model would see is lost.
 */
export const MAX_IMAGE_EDGE = 2000;

/**
 * Decoded bytes an attached image may carry. Base64 inflates this by 4/3,
 * which keeps it under Claude's 5 MB per-image cap with headroom.
 */
export const MAX_IMAGE_BYTES = 3_500_000;

/** Decoded byte count of a base64 data URI's payload. */
export function dataUriBytes(dataUri: string): number {
  const payload = dataUri.slice(dataUri.indexOf(",") + 1);
  const padding = payload.endsWith("==") ? 2 : payload.endsWith("=") ? 1 : 0;
  return Math.floor(payload.length * 3 / 4) - padding;
}

/** `width`×`height` scaled down so the longest edge is at most `maxEdge`. */
export function fittedSize(width: number, height: number, maxEdge = MAX_IMAGE_EDGE): { width: number; height: number } {
  const longest = Math.max(width, height);
  if (longest <= maxEdge) return { width, height };
  const scale = maxEdge / longest;
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

/** Draws the image at a size and returns it as a data URI of `mediaType`. */
export type ImageEncoder = (width: number, height: number, mediaType: string, quality?: number) => Promise<string>;

/**
 * Re-encode an image until it fits the edge and byte budgets: PNG first when
 * the source is PNG, so a resized screenshot keeps crisp text; then JPEG at
 * falling quality, then smaller, so any paste ends up sendable.
 */
export async function shrinkToFit(
  width: number,
  height: number,
  mediaType: string,
  encode: ImageEncoder,
): Promise<{ mediaType: string; dataUri: string }> {
  let size = fittedSize(width, height);
  if (mediaType === "image/png") {
    const png = await encode(size.width, size.height, "image/png");
    if (dataUriBytes(png) <= MAX_IMAGE_BYTES) return { mediaType: "image/png", dataUri: png };
  }
  for (;;) {
    let jpeg = "";
    for (const quality of [0.9, 0.8, 0.7]) {
      jpeg = await encode(size.width, size.height, "image/jpeg", quality);
      if (dataUriBytes(jpeg) <= MAX_IMAGE_BYTES) return { mediaType: "image/jpeg", dataUri: jpeg };
    }
    if (Math.max(size.width, size.height) <= 256) return { mediaType: "image/jpeg", dataUri: jpeg };
    size = fittedSize(size.width, size.height, Math.round(Math.max(size.width, size.height) * 0.75));
  }
}
