import { download, exportMarkdown, fileName, htmlDocument, pageCss, staticHtml } from "@/artifactExport";
import { bundleApp, splitPieces, type Bundle, type Piece } from "./bundle";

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

export async function articleHtml(article: HTMLElement, bundle: Bundle, fetcher: typeof fetch = fetch, origin: string = window.location.origin): Promise<string> {
  return staticHtml(article, blockSources(bundle), fetcher, origin);
}

export function exportAsMarkdown(bundle: Bundle, origin: string = window.location.origin): void {
  download(fileName(bundle.title, "md"), "text/markdown;charset=utf-8", exportMarkdown(bundle, origin));
}

export async function exportAsHtml(article: HTMLElement, bundle: Bundle): Promise<void> {
  const body = await articleHtml(article, bundle);
  const html = htmlDocument({ title: bundle.title, css: pageCss(), body, dark: document.documentElement.classList.contains("dark") });
  download(fileName(bundle.title, "html"), "text/html;charset=utf-8", html);
}

export function exportAsPdf(): void {
  window.print();
}
