// Drawing an exported page offscreen for its HTML file (A10): the shared-page
// reader's pieces, with the page's images as `data:` URIs, HTML blocks as
// placeholders `staticHtml` turns into sandboxed frames, and app blocks as a
// line saying where they run.

import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { pagesOrigin } from "../../artifactLinks";
import type { BundlePiece } from "../../artifactBundle";
import { staticHtml } from "../../artifactExport";
import { exportImages } from "../../pageExport";
import type { NotePageExport } from "../../types";
import { Markdown } from "../Markdown";
import { readingParts, SharedDrawing } from "./SharedPages";

/** How long a drawing may take to draw before the export goes without it. */
const SETTLE_MS = 8000;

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

/** Each HTML block's own HTML by block id, nested toggles included. */
function blockSources(pieces: BundlePiece[], into = new Map<string, string>()): Map<string, string> {
  for (const piece of pieces) {
    if (piece.kind === "html") into.set(piece.blockId, piece.html);
    if (piece.kind === "toggle") blockSources(piece.pieces, into);
  }
  return into;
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
  const host = document.createElement("div");
  host.setAttribute("aria-hidden", "true");
  host.className = "fixed -left-[10000px] top-0 w-[760px]";
  document.body.append(host);
  const root = createRoot(host);
  try {
    flushSync(() => {
      root.render(<article className="note-md font-reading text-foreground">
        <h1 className="m-0 mb-6 font-reading text-note-title font-semibold text-foreground">{page.title || "Untitled"}</h1>
        <ExportBody pieces={pieces} images={exportImages(page)} />
      </article>);
    });
    // Effects (a drawing's SVG export) start after the first commit.
    await new Promise(resolve => setTimeout(resolve, 0));
    await settled(host);
    const article = host.querySelector("article");
    if (!article) throw new Error("Bridge could not draw this page to export it.");
    return await staticHtml(article, blockSources(pieces));
  } finally {
    root.unmount();
    host.remove();
  }
}
