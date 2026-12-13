// How a published page's Markdown splits into Markdown runs and the Notes-only
// blocks between them (drawings, images, child-page links, toggles, databases,
// and web-only notices). Shared by Notes' shared-page reader and the web viewer
// (`cloud/viewer/src/bundle.ts`) so both recognize the exact same syntax.

export type BundlePiece =
  | { kind: "markdown"; text: string }
  | { kind: "drawing"; body: string }
  | { kind: "image"; alt: string; shortHash: string }
  | { kind: "toggle"; summary: string; pieces: BundlePiece[] }
  | { kind: "database"; blockId: string; title: string }
  | { kind: "page"; artifactId: string; title: string }
  | { kind: "notice"; block: "html" | "app" };

const ENTITIES: Record<string, string> = { "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'", "&amp;": "&" };
const unescape = (text: string) => text.replace(/&(?:lt|gt|quot|#39|amp);/g, entity => ENTITIES[entity] ?? entity);

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})\s*([A-Za-z0-9_-]*)/;
const DATABASE = /^ {0,3}<database block="(db-\d+)">([^<]*)<\/database>\s*$/;
const PAGE = /^ {0,3}<page\s+url="bridge:\/\/a\/(art_[A-Za-z0-9]{24})"\s*>([^<]*)<\/page>\s*$/;
const IMAGE = /^ {0,3}!\[([^\]]*)\]\(assets\/([0-9a-f]{16})\.(?:png|jpg|gif|webp|svg)\)\s*$/;
const DETAILS_OPEN = /^ {0,3}<details(?:\s[^>]*)?>\s*(?:<summary>(.*?)<\/summary>)?\s*$/;
const SUMMARY = /^ {0,3}<summary>(.*?)<\/summary>\s*$/;
const DETAILS_CLOSE = /^ {0,3}<\/details>\s*$/;

/** The page split into pieces, in order. Fenced code is never looked inside.
 *  `notices` turns `html` and `app` fences into web-only placeholders; pass
 *  `false` inside Bridge so `html` fences render in Bridge's sandboxed frame. */
export function splitBundlePieces(markdown: string, options: { notices?: boolean } = {}): BundlePiece[] {
  return splitLines(markdown.replaceAll("\r\n", "\n").split("\n"), options.notices ?? true);
}

function splitLines(lines: string[], notices: boolean): BundlePiece[] {
  const pieces: BundlePiece[] = [];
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
      const closeFence = new RegExp(`^ {0,3}${marker[0] === "`" ? "`" : "~"}{${marker.length},}\\s*$`);
      let end = index + 1;
      while (end < lines.length && !closeFence.test(lines[end] ?? "")) end += 1;
      const body = lines.slice(index + 1, end).join("\n");
      if (lang === "excalidraw") {
        flush();
        pieces.push({ kind: "drawing", body });
      } else if (notices && (lang === "html" || lang === "app")) {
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
        if (inFence) {
          if (new RegExp(`^ {0,3}${inFence[0] === "`" ? "`" : "~"}{${inFence.length},}\\s*$`).test(current)) inFence = null;
          continue;
        }
        const open = FENCE_OPEN.exec(current);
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
      pieces.push({ kind: "toggle", summary: unescape(summary ?? ""), pieces: splitLines(lines.slice(start, end), notices) });
      index = end;
      continue;
    }
    text.push(line);
  }
  flush();
  return pieces;
}
