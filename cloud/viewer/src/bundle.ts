// A published version (docs/artifacts.md, D3) and the pieces the viewer draws
// it in. Bridge's chat renderer draws the Markdown, with math, Mermaid and
// diagrams; the blocks only a notes page has (drawings, toggles, embedded
// databases, images, links to other pages) are split out here first, and
// `html` and `app` blocks become a notice: the viewer never runs a page's code.

export interface BundleImage {
  shortHash: string;
  sha256: string;
  mime: string;
  width?: number | null;
  height?: number | null;
}

export interface BundleColumn {
  id: string;
  name: string;
  type: string;
}

export interface BundleDatabase {
  blockId: string;
  title: string;
  viewKind?: string;
  columns: BundleColumn[];
  rows: { id: string; title: string; cells: Record<string, unknown> }[];
  truncated: boolean;
  totalRows: number;
}

export interface Bundle {
  schema: number;
  title: string;
  markdown: string;
  features: string[];
  databases: BundleDatabase[];
  apps: unknown[];
  images: BundleImage[];
}

export type Piece =
  | { kind: "markdown"; text: string }
  | { kind: "drawing"; body: string }
  | { kind: "image"; alt: string; shortHash: string }
  | { kind: "toggle"; summary: string; pieces: Piece[] }
  | { kind: "database"; blockId: string; title: string }
  | { kind: "page"; artifactId: string; title: string }
  | { kind: "notice"; block: "html" | "app" };

/** Whether a fetched value is a bundle this viewer can draw. */
export function isBundle(value: unknown): value is Bundle {
  const bundle = value as Partial<Bundle> | null;
  return (
    typeof bundle === "object" &&
    bundle !== null &&
    bundle.schema === 1 &&
    typeof bundle.markdown === "string" &&
    Array.isArray(bundle.features) &&
    Array.isArray(bundle.images) &&
    Array.isArray(bundle.databases)
  );
}

const ENTITIES: Record<string, string> = { "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'", "&amp;": "&" };
const unescape = (text: string) => text.replace(/&(?:lt|gt|quot|#39|amp);/g, (entity) => ENTITIES[entity] ?? entity);

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})\s*([A-Za-z0-9_-]*)/;
const DATABASE = /^ {0,3}<database block="(db-\d+)">([^<]*)<\/database>\s*$/;
const PAGE = /^ {0,3}<page url="bridge:\/\/a\/(art_[A-Za-z0-9]{24})">([^<]*)<\/page>\s*$/;
const IMAGE = /^ {0,3}!\[([^\]]*)\]\(assets\/([0-9a-f]{16})\.(?:png|jpg|gif|webp|svg)\)\s*$/;
const DETAILS_OPEN = /^ {0,3}<details(?:\s[^>]*)?>\s*(?:<summary>(.*?)<\/summary>)?\s*$/;
const SUMMARY = /^ {0,3}<summary>(.*?)<\/summary>\s*$/;
const DETAILS_CLOSE = /^ {0,3}<\/details>\s*$/;

/** The page split into pieces, in order. Fenced code is never looked inside. */
export function splitPieces(markdown: string): Piece[] {
  return splitLines(markdown.split("\n"));
}

function splitLines(lines: string[]): Piece[] {
  const pieces: Piece[] = [];
  let text: string[] = [];
  const flush = () => {
    const joined = text.join("\n");
    if (joined.trim() !== "") pieces.push({ kind: "markdown", text: joined });
    text = [];
  };
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    const fence = FENCE_OPEN.exec(line);
    if (fence) {
      const marker = fence[1] ?? "```";
      const lang = (fence[2] ?? "").toLowerCase();
      let end = index + 1;
      while (end < lines.length && !new RegExp(`^ {0,3}${marker[0] === "`" ? "`" : "~"}{${marker.length},}\\s*$`).test(lines[end] ?? "")) end += 1;
      const body = lines.slice(index + 1, end).join("\n");
      if (lang === "excalidraw") {
        flush();
        pieces.push({ kind: "drawing", body });
      } else if (lang === "html" || lang === "app") {
        flush();
        pieces.push({ kind: "notice", block: lang });
      } else {
        text.push(...lines.slice(index, Math.min(end + 1, lines.length)));
      }
      index = end;
      continue;
    }
    const database = DATABASE.exec(line);
    if (database) {
      flush();
      pieces.push({ kind: "database", blockId: database[1] ?? "", title: unescape(database[2] ?? "") });
      continue;
    }
    const page = PAGE.exec(line);
    if (page) {
      flush();
      pieces.push({ kind: "page", artifactId: page[1] ?? "", title: unescape(page[2] ?? "") });
      continue;
    }
    const image = IMAGE.exec(line);
    if (image) {
      flush();
      pieces.push({ kind: "image", alt: image[1] ?? "", shortHash: image[2] ?? "" });
      continue;
    }
    const details = DETAILS_OPEN.exec(line);
    if (details) {
      flush();
      let summary = details[1];
      let start = index + 1;
      if (summary === undefined) {
        const next = SUMMARY.exec(lines[start] ?? "");
        if (next) {
          summary = next[1];
          start += 1;
        }
      }
      // The matching close, counting nested toggles and skipping fenced code.
      let depth = 1;
      let end = start;
      let inFence: string | null = null;
      for (; end < lines.length; end += 1) {
        const current = lines[end] ?? "";
        const open = FENCE_OPEN.exec(current);
        if (inFence) {
          if (new RegExp(`^ {0,3}${inFence[0] === "`" ? "`" : "~"}{${inFence.length},}\\s*$`).test(current)) inFence = null;
          continue;
        }
        if (open) {
          inFence = open[1] ?? "```";
          continue;
        }
        if (DETAILS_OPEN.test(current)) depth += 1;
        else if (DETAILS_CLOSE.test(current)) {
          depth -= 1;
          if (depth === 0) break;
        }
      }
      pieces.push({ kind: "toggle", summary: unescape(summary ?? ""), pieces: splitLines(lines.slice(start, end)) });
      index = end;
      continue;
    }
    text.push(line);
  }
  flush();
  return pieces;
}
