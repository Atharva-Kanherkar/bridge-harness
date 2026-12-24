// An HTML block's own page images (A15). A block's frame has an opaque origin
// and no network, so it cannot fetch `assets/<16 hex>.<ext>` itself: the host
// puts the image's `data:` URI in the name's place just before the block runs.
// The saved source keeps the name.

/** A `data:` URI for an image of the page by its name, or null when there is none. */
export type BlockImages = (path: string) => Promise<string | null>;

/** The most `data:` URI text one block may gain, counted at every place a name shows. */
export const BLOCK_IMAGE_LIMIT = 20 * 1024 * 1024;
/** How long one image may take before the block runs without it. */
export const BLOCK_IMAGE_WAIT_MS = 10_000;

// A name counts only where a URL can start: an attribute, `url()` or a string.
const NAME = /(["'`(=]\s*|&quot;|&#39;)(assets\/[0-9a-f]{16}\.(?:png|jpg|gif|webp|svg))(?![\w./-])/g;

/** The 16 hex an image's name starts with, as a bundle's `shortHash`. */
export const assetHash = (path: string): string => path.slice("assets/".length, "assets/".length + 16);

function settled(image: Promise<string | null>): Promise<string | null> {
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve(null), BLOCK_IMAGE_WAIT_MS);
    image.catch(() => null).then(uri => {
      clearTimeout(timer);
      resolve(uri);
    });
  });
}

/** `html` with its page images inside it, or null when it names none, so a
 *  block without images starts at once. Never rejects: an image that is
 *  missing, slow or past the limit keeps its name. */
export function withBlockImages(html: string, images: BlockImages, limit: number = BLOCK_IMAGE_LIMIT): Promise<string> | null {
  const uses = new Map<string, number>();
  for (const [, , path] of html.matchAll(NAME)) if (path) uses.set(path, (uses.get(path) ?? 0) + 1);
  if (uses.size === 0) return null;
  const read = [...uses].map(async ([path, count]) => ({ path, count, uri: await settled(Promise.resolve().then(() => images(path))) }));
  return Promise.all(read).then(found => {
    const uris = new Map<string, string>();
    let left = limit;
    for (const { path, count, uri } of found) {
      if (!uri?.startsWith("data:image/") || uri.length * count > left) continue;
      left -= uri.length * count;
      uris.set(path, uri);
    }
    return html.replace(NAME, (whole, before: string, path: string) => {
      const uri = uris.get(path);
      return uri ? `${before}${uri}` : whole;
    });
  });
}

const IMAGE_TYPE = /^image\/(png|jpeg|gif|webp|svg\+xml)$/;

/** An image's type and bytes, or null when it does not load or is not an image. */
export async function imageBytes(src: string, fetcher: typeof fetch): Promise<{ type: string; bytes: Uint8Array } | null> {
  try {
    const response = await fetcher(src, { credentials: "same-origin" });
    const type = (response.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
    if (!response.ok || !IMAGE_TYPE.test(type)) return null;
    return { type, bytes: new Uint8Array(await response.arrayBuffer()) };
  } catch {
    return null;
  }
}

export const dataPrefix = (type: string) => `data:${type};base64,`;

export function dataUri({ type, bytes }: { type: string; bytes: Uint8Array }): string {
  let binary = "";
  for (let index = 0; index < bytes.length; index += 0x8000) binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  return `${dataPrefix(type)}${btoa(binary)}`;
}

/** Page images served over HTTP, as on the web: `source` answers an image's URL by its hash. */
export function fetchedImages(source: (shortHash: string) => string | undefined, fetcher: typeof fetch = fetch): BlockImages {
  return async path => {
    const src = source(assetHash(path));
    const image = src ? await imageBytes(src, fetcher) : null;
    return image && dataUri(image);
  };
}
