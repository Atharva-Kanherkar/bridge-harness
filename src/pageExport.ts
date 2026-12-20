import { invoke } from "@tauri-apps/api/core";
import { backendMode, bridgeApi } from "./api";
import { ExportTooLarge, HTML_EXPORT_LIMIT, download, exportMarkdown, fileName, htmlDocument, pageCss } from "./artifactExport";
import { pagesOrigin } from "./artifactLinks";
import type { NotePageExport } from "./types";

export type ExportFormat = "markdown" | "html" | "pdf";

export type ExportOutcome = { saved: true; path: string | null } | { saved: false };

export async function saveExportFile(name: string, extension: "md" | "html", contents: string): Promise<ExportOutcome> {
  if (backendMode() === "tauri") {
    const path = await invoke<string | null>("save_export_file", { name: name.replace(/\.(md|html)$/i, ""), extension, contents });
    return path ? { saved: true, path } : { saved: false };
  }
  download(name, extension === "md" ? "text/markdown;charset=utf-8" : "text/html;charset=utf-8", contents);
  return { saved: true, path: null };
}

export function exportImages(page: NotePageExport): Map<string, string> {
  return new Map(page.images.map(image => [image.shortHash, `data:${image.mime};base64,${image.data}`]));
}

export async function exportHtmlDocument(page: NotePageExport, render: (page: NotePageExport) => Promise<string>): Promise<string> {
  const body = await render(page);
  return htmlDocument({ title: page.title, css: pageCss(), body, dark: document.documentElement.classList.contains("dark") });
}

export function printHtml(html: string): Promise<void> {
  return new Promise(resolve => {
    const frame = document.createElement("iframe");
    frame.setAttribute("aria-hidden", "true");
    frame.tabIndex = -1;
    frame.className = "fixed -left-[10000px] top-0 h-[1px] w-[1px] border-0 opacity-0";
    frame.srcdoc = html;
    frame.onload = () => {
      const view = frame.contentWindow;
      const done = () => { frame.remove(); resolve(); };
      if (!view) return done();
      view.addEventListener("afterprint", done, { once: true });
      view.focus();
      view.print();
      setTimeout(done, 60_000);
    };
    document.body.append(frame);
  });
}

export async function exportPage(pageId: string, format: ExportFormat, render: (page: NotePageExport) => Promise<string>): Promise<ExportOutcome> {
  const page = await bridgeApi.exportNotePage(pageId);
  if (format === "markdown") {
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
