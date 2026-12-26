// Drawing an exported page offscreen for its HTML file (A10): the shared-page
// reader's pieces, with the page's images as `data:` URIs, HTML blocks as
// placeholders `staticHtml` turns into sandboxed frames, and app blocks as a
// line saying where they run.

import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { pagesOrigin } from "../../artifactLinks";
import { themeCode, type BundlePiece } from "../../artifactBundle";
import { ExportTooLarge, HTML_EXPORT_LIMIT, staticHtml, type BlockSource } from "../../artifactExport";
import { exportImages } from "../../pageExport";
import type { NotePageExport } from "../../types";
import { openSharedTheme } from "../../themes/shared";
import { assetHash } from "../interactive/blockImages";
import { rememberedHeight } from "../interactive/InteractiveBlock";
import { Markdown } from "../Markdown";
import { ThemeCredit, ThemeSample } from "../themes/ThemeSample";
import { readingParts, SharedDrawing } from "./SharedPages";

/** How long a drawing may take to draw before the export gives up. */
const SETTLE_MS = 8000;
export const SLOW_DRAWING = "A drawing on this page took too long to draw. Try exporting again.";

export function ExportBody({ pieces, images }: { pieces: BundlePiece[]; images: Map<string, string> }) {
  const origin = pagesOrigin();
  return <>
    {pieces.map((piece, index) => {
      const key = `${piece.kind}-${index}`;
      switch (piece.kind) {
        case "markdown":
          return <Markdown key={key} text={piece.text} />;
        case "image": {
          const source = images.get(piece.shortHash);
          return source
            ? <img key={key} src={source} alt={piece.alt} className="max-w-full rounded-card" />
            : <p key={key} className="m-0 font-sans text-meta text-muted-foreground">[Image unavailable{piece.alt ? `: ${piece.alt}` : ""}]</p>;
        }
        case "drawing":
          return <SharedDrawing key={key} body={piece.body} />;
        case "theme": {
          const theme = openSharedTheme(piece.body);
          return theme ? <div key={key} className="space-y-3"><ThemeSample theme={theme} /><ThemeCredit theme={theme} /></div> : <Markdown key={key} text={themeCode(piece.body)} />;
        }
        case "page":
          return <p key={key}><a href={origin ? `${origin}/a/${piece.artifactId}` : `bridge://a/${piece.artifactId}`}>{piece.title || "Untitled"}</a></p>;
        case "toggle":
          return <details key={key} open>
            <summary className="font-semibold text-foreground">{piece.summary || "Toggle"}</summary>
            <div className="note-md mt-3 pl-5"><ExportBody pieces={piece.pieces} images={images} /></div>
          </details>;
        case "database":
          return <Markdown key={key} text={`**${piece.title || "Database"}**`} />;
        case "html":
          return <div key={key} data-export-block={piece.blockId} />;
        case "app":
          return <p key={key} className="m-0 font-sans text-meta text-muted-foreground">[Interactive app: open this page in Bridge to use it]</p>;
        case "notice":
          return null;
      }
    })}
  </>;
}

/** Each HTML block's source by block id, nested toggles included. */
function blockSources(pieces: BundlePiece[], into = new Map<string, BlockSource>()): Map<string, BlockSource> {
  for (const piece of pieces) {
    if (piece.kind === "html") into.set(piece.blockId, { kind: "html", html: piece.html, height: rememberedHeight(piece.html) });
    if (piece.kind === "toggle") blockSources(piece.pieces, into);
  }
  return into;
}

/**
 * Refuse a page whose images, counted at every place they show, would pass the
 * HTML file's cap: each occurrence becomes its own `data:` URI, so core's
 * once-per-image count is not enough. Checked before anything is drawn.
 */
export function checkExportSize(markdown: string, pieces: BundlePiece[], images: ReadonlyMap<string, string>): void {
  let bytes = new TextEncoder().encode(markdown).length;
  const walk = (list: BundlePiece[]) => {
    for (const piece of list) {
      if (piece.kind === "image") bytes += images.get(piece.shortHash)?.length ?? 0;
      else if (piece.kind === "toggle") walk(piece.pieces);
      if (bytes > HTML_EXPORT_LIMIT) throw new ExportTooLarge(bytes);
    }
  };
  walk(pieces);
}

async function settled(root: HTMLElement): Promise<void> {
  const until = Date.now() + SETTLE_MS;
  while (root.querySelector('[aria-busy="true"]') && Date.now() < until) {
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

/** The exported page drawn offscreen, as static self-contained HTML. */
export async function renderExportHtml(page: NotePageExport): Promise<string> {
  const pieces = readingParts(page.markdown, true);
  const images = exportImages(page);
  checkExportSize(page.markdown, pieces, images);
  const host = document.createElement("div");
  host.setAttribute("aria-hidden", "true");
  host.className = "fixed -left-[10000px] top-0 w-[760px]";
  document.body.append(host);
  const root = createRoot(host);
  try {
    flushSync(() => {
      root.render(<article className="note-md font-reading text-foreground">
        <h1 className="m-0 mb-6 font-reading text-note-title font-semibold text-foreground">{page.title || "Untitled"}</h1>
        <ExportBody pieces={pieces} images={images} />
      </article>);
    });
    // Effects (a drawing's SVG export) start after the first commit.
    await new Promise(resolve => setTimeout(resolve, 0));
    await settled(host);
    // A drawing still loading would print as a grey box: say so, and let the person try again.
    if (host.querySelector('[aria-busy="true"]')) throw new Error(SLOW_DRAWING);
    const article = host.querySelector("article");
    if (!article) throw new Error("Bridge could not draw this page to export it.");
    return await staticHtml(article, blockSources(pieces), { images: async path => images.get(assetHash(path)) ?? null });
  } finally {
    root.unmount();
    host.remove();
  }
}
