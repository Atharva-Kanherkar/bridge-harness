// A published page, drawn read-only. The Markdown goes through Bridge's own
// renderer, so a page looks the way it does in Bridge; drawings use the notes
// editor's Excalidraw preview, loaded only when the page has one.

import { lazy, Suspense, useEffect, useMemo, useState } from "react";
import { ChevronRight, Code2, FileText, Table2 } from "lucide-react";
import { useDarkTheme } from "@/appearance";
import { onlyHtmlBlock, pieceKeys } from "@/artifactBundle";
import { Markdown, loadMath } from "@/components/Markdown";
import { themeLink } from "@/themes/link";
import { fetchedImages, type BlockImages } from "@/components/interactive/blockImages";
import { InteractiveBlock } from "@/components/interactive/InteractiveBlock";
import { PageMode } from "@/components/interactive/PageMode";
import { AppBlockView } from "@/components/interactive/AppBlock";
import { snapshotCaller } from "@/components/interactive/appHost";
import { Skeleton, SkeletonRegion } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import { parseScene } from "@/components/notes/editor/drawingScene";
import { bundleApp, runsBlock, splitPieces, type Bundle, type BundleDatabase, type Piece } from "./bundle";
import type { Blocks } from "./blocks";

const DrawingPreview = lazy(() => import("@/components/notes/editor/drawingCanvas").then((module) => ({ default: module.DrawingPreview })));
const ThemeBlock = lazy(() => import("./ThemeBlock").then((module) => ({ default: module.ThemeBlock })));

function Drawing({ body }: { body: string }) {
  const scene = useMemo(() => parseScene(body), [body]);
  const dark = useDarkTheme();
  if (!scene) return <Markdown text={`\`\`\`\n${body}\n\`\`\``} />;
  return (
    <figure data-drawing="" className="m-0 overflow-hidden rounded-lg border border-border bg-card">
      <Suspense fallback={<SkeletonRegion label="Opening the drawing"><Skeleton className="h-40 w-full rounded-none" /></SkeletonRegion>}>
        <DrawingPreview scene={scene} dark={dark} />
      </Suspense>
    </figure>
  );
}

/**
 * An image of the page. Until its bytes arrive it is a shimmering block of its
 * own size (or a fixed height when the bundle has none), so the text around it
 * does not jump. A failed image drops the shimmer and shows its alt text.
 */
function PageImage({ src, alt, width, height }: { src: string; alt: string; width?: number; height?: number }) {
  const [settled, setSettled] = useState(false);
  const sized = Boolean(width && height);
  return (
    <img
      src={src}
      alt={alt}
      loading="lazy"
      width={width}
      height={height}
      aria-busy={settled ? undefined : true}
      onLoad={() => setSettled(true)}
      onError={() => setSettled(true)}
      className={cn("h-auto max-w-full rounded-lg border border-border", !settled && "skeleton-shimmer", !settled && !sized && "min-h-40 w-full")}
    />
  );
}

function cellText(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (Array.isArray(value)) return value.map(cellText).join(", ");
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

function Database({ database, title }: { database: BundleDatabase | undefined; title: string }) {
  if (!database) {
    return (
      <div className="flex items-center gap-2 rounded-lg border border-border px-3 py-2 text-ui text-muted-foreground">
        <Table2 size={14} aria-hidden="true" />
        {title || "Database"}
      </div>
    );
  }
  return (
    <section className="overflow-hidden rounded-lg border border-border" aria-label={database.title || title || "Database"}>
      <header className="flex items-center gap-2 border-b border-border px-3 py-2 text-ui font-medium">
        <Table2 size={14} aria-hidden="true" className="text-muted-foreground" />
        {database.title || title || "Database"}
      </header>
      <div className="overflow-x-auto">
        <table className="w-full border-collapse text-ui">
          <thead>
            <tr className="text-left text-muted-foreground">
              <th className="border-b border-border px-3 py-1.5 font-medium">Name</th>
              {database.columns.map((column) => (
                <th key={column.id} className="border-b border-border px-3 py-1.5 font-medium">
                  {column.name}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {database.rows.map((row) => (
              <tr key={row.id} className="border-b border-border last:border-b-0">
                <td className="px-3 py-1.5">{row.title}</td>
                {database.columns.map((column) => (
                  <td key={column.id} className="px-3 py-1.5 text-muted-foreground">
                    {cellText(row.cells[column.id])}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {database.truncated && (
        <p className="border-t border-border px-3 py-1.5 text-meta text-muted-foreground">
          Showing {database.rows.length} of {database.totalRows} rows.
        </p>
      )}
    </section>
  );
}

/** The page's images for its HTML blocks, by the hash their names carry. */
export const bundleImages = (bundle: Bundle, asset: (sha256: string) => string, fetcher?: typeof fetch): BlockImages =>
  fetchedImages((shortHash) => {
    const image = bundle.images.find((candidate) => candidate.shortHash === shortHash);
    return image && asset(image.sha256);
  }, fetcher);

/** An HTML block, run in the sandbox host's frame. Comments quote around it, never inside. */
function HtmlBlock({ blockId, html, blocks, images, page }: { blockId: string; html: string; blocks: Blocks; images: BlockImages; page: boolean }) {
  const dark = useDarkTheme();
  const block = <InteractiveBlock html={html} blockId={blockId} frame={blocks.frame} storage={blocks.storage(blockId)} consent={blocks.consent(blockId)} theme={dark ? "dark" : "light"} images={images} fill={page} />;
  return (
    <div data-comment-skip="" data-export-block={blockId}>
      <PageMode on={page}>{block}</PageMode>
    </div>
  );
}

/** What a web reader is told about an app block's data. */
export const APP_LIVE_IN_BRIDGE = "Live data runs only in the Bridge app, with your own connection.";
export const APP_UNAVAILABLE = "This app isn't in this version of the page.";

/** An app block: the published view, on the author's kept reads when they chose to keep any. Cloud never runs a tool. */
function AppBlock({ blockId, bundle, blocks }: { blockId: string; bundle: Bundle; blocks: Blocks }) {
  const dark = useDarkTheme();
  const app = bundleApp(bundle, blockId);
  const callTool = useMemo(() => snapshotCaller(app?.snapshot?.calls ?? []), [app]);
  if (!app) {
    return (
      <div role="note" className="rounded-lg border border-dashed border-border px-3 py-2 text-ui text-muted-foreground">
        {APP_UNAVAILABLE}
      </div>
    );
  }
  return (
    <div data-comment-skip="" data-export-block={blockId}>
      <AppBlockView
        info={app}
        view={app.viewHtml}
        blockId={blockId}
        frame={blocks.frame}
        storage={blocks.storage(blockId)}
        consent={blocks.consent(blockId)}
        theme={dark ? "dark" : "light"}
        callTool={callTool}
        snapshotAt={app.snapshot?.at ?? null}
        status={app.snapshot ? undefined : APP_LIVE_IN_BRIDGE}
      />
    </div>
  );
}

/** The themes of a page, in the order the core counts them. */
const themesOf = (pieces: readonly Piece[]): string[] => pieces.flatMap((piece) => (piece.kind === "toggle" ? themesOf(piece.pieces) : piece.kind === "theme" ? [piece.body] : []));

function Pieces({ pieces, bundle, asset, blocks, embedded, addTheme, page = false }: { /** The link that adds a theme of this page to Bridge. */ addTheme: (body: string) => string | null; pieces: Piece[]; bundle: Bundle; asset: (sha256: string) => string; blocks: Blocks | null; embedded: boolean; /** The pieces are one HTML block, which fills the reading area. */ page?: boolean }) {
  const keys = pieceKeys(pieces);
  return (
    <>
      {pieces.map((piece, index) => {
        const key = keys[index];
        switch (piece.kind) {
          case "markdown":
            return <Markdown key={key} text={piece.text} />;
          case "drawing":
            return <Drawing key={key} body={piece.body} />;
          case "theme":
            return (
              <Suspense key={key} fallback={<div className="skeleton-shimmer h-56 rounded-lg" aria-busy="true" />}>
                <ThemeBlock body={piece.body} link={addTheme(piece.body)} image={(shortHash) => { const found = bundle.images.find((candidate) => candidate.shortHash === shortHash); return found ? asset(found.sha256) : null; }} />
              </Suspense>
            );
          case "image": {
            const image = bundle.images.find((candidate) => candidate.shortHash === piece.shortHash);
            if (!image) return null;
            return (
              <PageImage key={key} src={asset(image.sha256)} alt={piece.alt} width={image.width ?? undefined} height={image.height ?? undefined} />
            );
          }
          case "toggle":
            return (
              <details key={key} className="group/toggle">
                <summary className="flex cursor-default list-none items-center gap-1.5 font-medium [&::-webkit-details-marker]:hidden">
                  <ChevronRight size={14} aria-hidden="true" className="text-muted-foreground transition-transform group-open/toggle:rotate-90" />
                  {piece.summary || "Toggle"}
                </summary>
                <div className="mt-2 flex flex-col gap-3 pl-5">
                  <Pieces pieces={piece.pieces} bundle={bundle} asset={asset} blocks={blocks} embedded={embedded} addTheme={addTheme} />
                </div>
              </details>
            );
          case "database":
            return <Database key={key} title={piece.title} database={bundle.databases.find((database) => database.blockId === piece.blockId)} />;
          case "page":
            return (
              // In another site's frame the page route refuses to be framed, so it opens in a new tab.
              <a key={key} href={`/a/${piece.artifactId}`} {...(embedded ? { target: "_blank", rel: "noopener noreferrer" } : {})} className="flex w-fit items-center gap-2 rounded-lg border border-border px-3 py-2 text-ui hover:bg-accent">
                <FileText size={14} aria-hidden="true" className="text-muted-foreground" />
                {piece.title || "Untitled"}
              </a>
            );
          case "notice":
            return (
              <div key={key} role="note" data-export-block={piece.blockId} className="flex items-center gap-2 rounded-lg border border-dashed border-border px-3 py-2 text-ui text-muted-foreground">
                <Code2 size={14} aria-hidden="true" />
                {piece.block === "app" ? "This app runs in Bridge. Open the page in Bridge to use it." : "This HTML block shows in Bridge only."}
              </div>
            );
          case "html":
            return blocks ? <HtmlBlock key={key} blockId={piece.blockId} html={piece.html} blocks={blocks} images={bundleImages(bundle, asset)} page={page} /> : null;
          case "app":
            return blocks ? <AppBlock key={key} blockId={piece.blockId} bundle={bundle} blocks={blocks} /> : null;
        }
      })}
    </>
  );
}

/** Whether the page is one running HTML block, which gets the window instead of a column. */
export function fillsWindow(bundle: Bundle, blocks: Blocks | null): boolean {
  return blocks !== null && onlyHtmlBlock(splitPieces(bundle.markdown, true)) !== null;
}

/** Said on a public page that runs someone's code. */
export const NOT_CHECKED = "Made by a Bridge user. Not checked by Bridge.";

interface PageProps {
  bundle: Bundle;
  asset: (sha256: string) => string;
  blocks?: Blocks | null;
  /** Framed by another site (A10). */
  embedded?: boolean;
  /** Opened by its public link, by anyone who has it. */
  publicLink?: boolean;
  /** What a link into Bridge calls this page (`@/themes/link`). Left out for an earlier version: Bridge would add the latest. */
  linkName?: string;
}

export function Page({ bundle, asset, blocks = null, embedded = false, publicLink = false, linkName }: PageProps) {
  const interactive = blocks !== null;
  const fills = !embedded && fillsWindow(bundle, blocks);
  const pieces = useMemo(() => splitPieces(bundle.markdown, interactive), [bundle.markdown, interactive]);
  const themes = useMemo(() => themesOf(pieces), [pieces]);
  useEffect(() => {
    // Math's stylesheet and KaTeX itself load only for a page that has math.
    if (!bundle.features.includes("math")) return;
    void import("katex/dist/katex.min.css");
    void loadMath();
  }, [bundle.features]);
  return (
    <>
      {/* Outside the article, which is what an export copies. */}
      {publicLink && interactive && runsBlock(pieces) && (
        <p role="note" className={cn("text-meta text-muted-foreground print:hidden", fills && "flex h-8 shrink-0 items-center px-4")}>
          {NOT_CHECKED}
        </p>
      )}
      <article className="note-md print:[&>*]:break-inside-avoid">
        {/* The title is not in the page's words, so comment quotes leave it out. */}
        {bundle.title && (
          <h1 data-comment-skip="" className="font-reading text-note-title font-semibold text-foreground">
            {bundle.title}
          </h1>
        )}
        <Pieces pieces={pieces} bundle={bundle} asset={asset} blocks={blocks} embedded={embedded} addTheme={(body) => (linkName ? themeLink(linkName, themes.indexOf(body) + 1) : null)} page={onlyHtmlBlock(pieces) !== null} />
      </article>
    </>
  );
}
