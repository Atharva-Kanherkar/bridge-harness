// Exporting a Notes page as files (A10). Core builds the page exactly as a
// publish would (`notes/export_page`) and uploads nothing; the formats come
// from `artifactExport.ts`, the module the web viewer uses, so the desktop
// and web exports cannot drift.

import { invoke } from "@tauri-apps/api/core";
import { backendMode, bridgeApi } from "./api";
import { ExportTooLarge, HTML_EXPORT_LIMIT, download, exportMarkdown, fileName, htmlDocument, pageCss } from "./artifactExport";
import { pagesOrigin } from "./artifactLinks";
import type { NotePageExport } from "./types";

export type ExportFormat = "markdown" | "html" | "pdf";

/** What happened: saved (where, when the shell says), or cancelled. */
export type ExportOutcome = { saved: true; path: string | null } | { saved: false };

/**
 * Save a file the person names. On the desktop the shell shows the save panel
 * and writes only where they choose; elsewhere the browser downloads it.
 */
export async function saveExportFile(name: string, extension: "md" | "html" | "json", contents: string): Promise<ExportOutcome> {
  if (backendMode() === "tauri") {
    const path = await invoke<string | null>("save_export_file", { name: name.replace(/\.(md|html|json)$/i, ""), extension, contents });
    return path ? { saved: true, path } : { saved: false };
  }
  download(name, `${{ md: "text/markdown", html: "text/html", json: "application/json" }[extension]};charset=utf-8`, contents);
  return { saved: true, path: null };
}

/** The exported page's images as `data:` URIs, by the 16 hex its Markdown names them with. */
export function exportImages(page: NotePageExport): Map<string, string> {
  return new Map(page.images.map(image => [image.shortHash, `data:${image.mime};base64,${image.data}`]));
}

/** The page as one HTML file: `render` draws it offscreen and answers its static HTML. */
export async function exportHtmlDocument(page: NotePageExport, render: (page: NotePageExport) => Promise<string>): Promise<string> {
  const body = await render(page);
  return htmlDocument({ title: page.title, css: pageCss(), body, dark: document.documentElement.classList.contains("dark") });
}

/** How long a page's blocks get to finish drawing before it prints: Chart.js
 *  animates for a second, and nothing tells the page when a block is done. */
export const PRINT_SETTLE_MS = 1_500;

/** Print the HTML from a hidden frame, so the save-as-PDF panel shows the page
 *  alone. The frame is as wide as a page: a chart draws at the width it finds. */
export function printHtml(html: string): Promise<void> {
  return new Promise(resolve => {
    const frame = document.createElement("iframe");
    frame.setAttribute("aria-hidden", "true");
    frame.tabIndex = -1;
    frame.className = "fixed -left-[10000px] top-0 h-[900px] w-[760px] border-0 opacity-0";
    frame.srcdoc = html;
    frame.onload = () => {
      const view = frame.contentWindow;
      const done = () => { frame.remove(); resolve(); };
      if (!view) return done();
      view.addEventListener("afterprint", done, { once: true });
      const print = () => {
        view.focus();
        view.print();
        // WebKit's print may return before the panel closes and never fire afterprint.
        setTimeout(done, 60_000);
      };
      if (view.document.querySelector("iframe")) setTimeout(print, PRINT_SETTLE_MS);
      else print();
    };
    document.body.append(frame);
  });
}

/** Export `pageId` as `format`. Throws with a message a person can read; cancelling is not an error. */
export async function exportPage(pageId: string, format: ExportFormat, render: (page: NotePageExport) => Promise<string>): Promise<ExportOutcome> {
  const page = await bridgeApi.exportNotePage(pageId);
  if (format === "markdown") {
    // Images go inside the file as `data:` URIs: a Markdown file saved alone has no assets folder.
    const markdown = exportMarkdown({ title: page.title, markdown: page.markdown, databases: [] }, pagesOrigin(), exportImages(page));
    const bytes = new TextEncoder().encode(markdown).length;
    if (bytes > HTML_EXPORT_LIMIT) throw new ExportTooLarge(bytes);
    return saveExportFile(fileName(page.title, "md"), "md", markdown);
  }
  const html = await exportHtmlDocument(page, render);
  if (format === "html") return saveExportFile(fileName(page.title, "html"), "html", html);
  await printHtml(html);
  return { saved: true, path: null };
}
