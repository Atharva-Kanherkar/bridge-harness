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
  | { kind: "notice"; block: "html" | "app" }
  | { kind: "html"; blockId: string; html: string };

/** A block id: what an interactive block's storage is keyed by (A9). */
export const BLOCK_ID = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * An HTML block's id, the same in Bridge, the web viewer and
 * `notes/publish.rs`: the `id=<id>` word of its fence's info string when that
 * is a valid id, does not start with `html-` and no earlier block took it;
 * otherwise `html-<n>`, its 1-based position among the page's HTML fences.
 * `used` collects the ids handed out so far, in page order.
 */
export function htmlBlockId(info: string, position: number, used: Set<string>): string {
  const explicit = info.trim().split(/\s+/).slice(1).find(word => word.startsWith("id="))?.slice(3);
  const id = explicit !== undefined && BLOCK_ID.test(explicit) && !explicit.startsWith("html-") && !used.has(explicit) ? explicit : `html-${position}`;
  used.add(id);
  return id;
}

/** Whether a fence's info string makes it an HTML block: its first word is `html`. */
export const isHtmlInfo = (info: string) => (info.trim().split(/\s+/)[0] ?? "").toLowerCase() === "html";

const ENTITIES: Record<string, string> = { "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'", "&amp;": "&" };
const unescape = (text: string) => text.replace(/&(?:lt|gt|quot|#39|amp);/g, entity => ENTITIES[entity] ?? entity);

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})\s*([A-Za-z0-9_-]*)(.*)$/;
const DATABASE = /^ {0,3}<database block="(db-\d+)">([^<]*)<\/database>\s*$/;
const PAGE = /^ {0,3}<page\s+url="bridge:\/\/a\/(art_[A-Za-z0-9]{24})"\s*>([^<]*)<\/page>\s*$/;
const IMAGE = /^ {0,3}!\[([^\]]*)\]\(assets\/([0-9a-f]{16})\.(?:png|jpg|gif|webp|svg)\)\s*$/;
const DETAILS_OPEN = /^ {0,3}<details(?:\s[^>]*)?>\s*(?:<summary>(.*?)<\/summary>)?\s*$/;
const SUMMARY = /^ {0,3}<summary>(.*?)<\/summary>\s*$/;
const DETAILS_CLOSE = /^ {0,3}<\/details>\s*$/;

/** The page split into pieces, in order. Fenced code is never looked inside.
 *  `interactive` makes each `html` fence an `html` piece with its block id, to
 *  run in an interactive block; otherwise `notices` turns `html` and `app`
 *  fences into web-only placeholders. Pass both `false` inside Bridge to keep
 *  `html` fences in the Markdown, for Bridge's static frame. */
export function splitBundlePieces(markdown: string, options: { notices?: boolean; interactive?: boolean } = {}): BundlePiece[] {
  const blocks: HtmlCount = { interactive: options.interactive ?? false, position: 0, used: new Set() };
  return splitLines(markdown.replaceAll("\r\n", "\n").split("\n"), options.notices ?? true, blocks);
}

interface HtmlCount {
  interactive: boolean;
  position: number;
  used: Set<string>;
}

function splitLines(lines: string[], notices: boolean, blocks: HtmlCount): BundlePiece[] {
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
      const info = `${fence[2] ?? ""}${fence[3] ?? ""}`;
      const closeFence = new RegExp(`^ {0,3}${marker[0] === "`" ? "`" : "~"}{${marker.length},}\\s*$`);
      let end = index + 1;
      while (end < lines.length && !closeFence.test(lines[end] ?? "")) end += 1;
      const body = lines.slice(index + 1, end).join("\n");
      if (lang === "excalidraw") {
        flush();
        pieces.push({ kind: "drawing", body });
      } else if (blocks.interactive && lang === "html" && isHtmlInfo(info)) {
        flush();
        blocks.position += 1;
        pieces.push({ kind: "html", blockId: htmlBlockId(info, blocks.position, blocks.used), html: body });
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
      pieces.push({ kind: "toggle", summary: unescape(summary ?? ""), pieces: splitLines(lines.slice(start, end), notices, blocks) });
      index = end;
      continue;
    }
    text.push(line);
  }
  flush();
  return pieces;
}
