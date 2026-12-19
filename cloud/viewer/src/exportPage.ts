// The reader's Export menu (A10): the page as Markdown, one HTML file, or PDF,
// built from what is already on screen. Nothing is sent anywhere.

import { ExportTooLarge, HTML_EXPORT_LIMIT, exportMarkdown, fileName, htmlDocument, sandboxFrame } from "@/artifactExport";
import { bundleApp, splitPieces, type Bundle, type Piece } from "./bundle";

/** Each interactive block's HTML by block id: an HTML block's own, an app's view. */
export function blockSources(bundle: Bundle): Map<string, string> {
  const sources = new Map<string, string>();
  const walk = (pieces: Piece[]) => {
    for (const piece of pieces) {
      if (piece.kind === "html") sources.set(piece.blockId, piece.html);
      else if (piece.kind === "app") {
        const app = bundleApp(bundle, piece.blockId);
        if (app) sources.set(piece.blockId, app.viewHtml);
      } else if (piece.kind === "toggle") walk(piece.pieces);
    }
  };
  walk(splitPieces(bundle.markdown, true));
  return sources;
}

const IMAGE_TYPE = /^image\/(png|jpeg|gif|webp|svg\+xml)$/;

/** An image's type and bytes, or null when it does not load or is not an image. */
async function imageBytes(src: string, fetcher: typeof fetch): Promise<{ type: string; bytes: Uint8Array } | null> {
  try {
    const response = await fetcher(src, { credentials: "same-origin" });
    const type = (response.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
    if (!response.ok || !IMAGE_TYPE.test(type)) return null;
    return { type, bytes: new Uint8Array(await response.arrayBuffer()) };
  } catch {
    return null;
  }
}

const dataPrefix = (type: string) => `data:${type};base64,`;

function dataUri({ type, bytes }: { type: string; bytes: Uint8Array }): string {
  let binary = "";
  for (let index = 0; index < bytes.length; index += 0x8000) binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  return `${dataPrefix(type)}${btoa(binary)}`;
}

/** At most this many images download at once. */
const IMAGE_FETCHES = 4;

const FRAME_MARK = "data-export-frame";

/**
 * The article as static, self-contained HTML: interactive blocks become
 * sandboxed frames of their own HTML, the page's images become `data:` URIs,
 * and no script, other frame or inline handler survives.
 */
export async function articleHtml(article: HTMLElement, bundle: Bundle, fetcher: typeof fetch = fetch, origin: string = window.location.origin): Promise<string> {
  const copy = article.cloneNode(true) as HTMLElement;
  const sources = blockSources(bundle);
  for (const node of [...copy.querySelectorAll("script, iframe, object, embed, template, noscript")]) node.remove();
  for (const block of [...copy.querySelectorAll<HTMLElement>("[data-export-block]")]) {
    // A running block or, on a site that runs none, its notice: both become the block's own frame.
    const html = sources.get(block.dataset.exportBlock ?? "");
    block.removeAttribute("data-export-block");
    if (html === undefined) continue;
    const holder = copy.ownerDocument.createElement("div");
    holder.innerHTML = sandboxFrame(html);
    holder.firstElementChild?.setAttribute(FRAME_MARK, "");
    block.replaceWith(...holder.childNodes);
  }
  for (const element of [copy, ...copy.querySelectorAll<HTMLElement>("*")]) {
    for (const attribute of [...element.attributes]) {
      const name = attribute.name.toLowerCase();
      if (name.startsWith("on") || ((name === "href" || name === "src" || name === "xlink:href") && /^\s*javascript:/i.test(attribute.value))) element.removeAttribute(attribute.name);
    }
    element.removeAttribute("aria-busy");
  }
  // A saved file has no site behind it: `/a/<id>` links go back to the viewer; `#` links stay.
  for (const link of copy.querySelectorAll<HTMLAnchorElement>("a[href]")) {
    const href = link.getAttribute("href") ?? "";
    if (href.startsWith("/") && !href.startsWith("//")) link.setAttribute("href", new URL(href, origin).href);
  }
  for (const frame of [...copy.querySelectorAll("iframe")]) if (!frame.hasAttribute(FRAME_MARK)) frame.remove();
  for (const frame of [...copy.querySelectorAll(`[${FRAME_MARK}]`)]) frame.removeAttribute(FRAME_MARK);
  // Each URL downloads once, a few at a time, and every place it shows is
  // charged against the cap before its `data:` URI is built, so a page past
  // the cap stops early instead of filling the tab.
  const uses = new Map<string, HTMLImageElement[]>();
  for (const image of copy.querySelectorAll<HTMLImageElement>("img")) {
    const src = image.getAttribute("src") ?? "";
    if (src.startsWith("data:")) continue;
    image.removeAttribute("loading");
    image.removeAttribute("srcset");
    uses.set(src, [...(uses.get(src) ?? []), image]);
  }
  const alt = (image: HTMLImageElement) => image.replaceWith(copy.ownerDocument.createTextNode(image.getAttribute("alt") ?? ""));
  let size = new TextEncoder().encode(copy.outerHTML).length;
  const queue = [...uses.entries()];
  let stopped = false;
  const worker = async () => {
    for (let next = queue.shift(); next && !stopped; next = queue.shift()) {
      const [src, images] = next;
      const image = src ? await imageBytes(src, fetcher) : null;
      if (stopped) return;
      if (!image) {
        images.forEach(alt);
        continue;
      }
      const each = dataPrefix(image.type).length + Math.ceil(image.bytes.length / 3) * 4 - src.length;
      size += each * images.length;
      if (size > HTML_EXPORT_LIMIT) {
        stopped = true;
        throw new ExportTooLarge(size);
      }
      const uri = dataUri(image);
      for (const element of images) element.setAttribute("src", uri);
    }
  };
  await Promise.all(Array.from({ length: Math.min(IMAGE_FETCHES, queue.length) }, worker));
  return copy.outerHTML;
}

/** The page's own stylesheets as text; a sheet the browser will not read is left out. */
export function pageCss(doc: Document = document): string {
  const parts: string[] = [];
  for (const sheet of [...doc.styleSheets]) {
    try {
      parts.push([...sheet.cssRules].map((rule) => rule.cssText).join("\n"));
    } catch {
      // Another origin's sheet: its rules are not readable, and not needed.
    }
  }
  return parts.join("\n");
}

function download(name: string, type: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.rel = "noopener";
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function exportAsMarkdown(bundle: Bundle, origin: string = window.location.origin): void {
  download(fileName(bundle.title, "md"), "text/markdown;charset=utf-8", exportMarkdown(bundle, origin));
}

/** Throws `ExportTooLarge` above the cap; nothing downloads then. */
export async function exportAsHtml(article: HTMLElement, bundle: Bundle): Promise<void> {
  const body = await articleHtml(article, bundle);
  const html = htmlDocument({ title: bundle.title, css: pageCss(), body, dark: document.documentElement.classList.contains("dark") });
  download(fileName(bundle.title, "html"), "text/html;charset=utf-8", html);
}

export function exportAsPdf(): void {
  window.print();
}
