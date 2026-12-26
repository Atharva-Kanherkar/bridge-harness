// How a published page's Markdown splits into Markdown runs and the Notes-only
// blocks between them (drawings, color themes, images, child-page links, toggles, databases,
// and web-only notices). Shared by Notes' shared-page reader and the web viewer
// (`cloud/viewer/src/bundle.ts`) so both recognize the exact same syntax.

export type BundlePiece =
  | { kind: "markdown"; text: string }
  | { kind: "drawing"; body: string }
  /** A color theme (`themes/share.rs`), not checked yet. */
  | { kind: "theme"; body: string }
  | { kind: "image"; alt: string; shortHash: string }
  | { kind: "toggle"; summary: string; pieces: BundlePiece[] }
  | { kind: "database"; blockId: string; title: string }
  | { kind: "page"; artifactId: string; title: string }
  /** A block shown as a notice; `blockId` is the id it would run under, so an export can still find its code. */
  | { kind: "notice"; block: "html" | "app"; blockId?: string }
  | { kind: "html"; blockId: string; html: string }
  | { kind: "app"; blockId: string; appId: string; snapshot: boolean };

/** The first word of a color theme's fence. */
export const THEME_FENCE = "bridge-theme";

/** A block id: what an interactive block's storage is keyed by (A9). */
export const BLOCK_ID = /^[A-Za-z0-9_-]{1,64}$/;

export type BlockKind = "html" | "app";

/**
 * An interactive block's id, the same in Bridge, the web viewer and
 * `notes/publish.rs`: the `id=<id>` word of its fence's info string when that
 * is a valid id, starts with neither `html-` nor `app-` and no earlier block
 * of either kind took it; otherwise `html-<n>` or `app-<n>`, its 1-based
 * position among the page's fences of its kind. `used` collects the ids
 * handed out so far, in page order, across both kinds.
 */
export function blockIdFor(kind: BlockKind, info: string, position: number, used: Set<string>): string {
  const explicit = info.trim().split(/\s+/).slice(1).find(word => word.startsWith("id="))?.slice(3);
  const ok = explicit !== undefined && BLOCK_ID.test(explicit) && !explicit.startsWith("html-") && !explicit.startsWith("app-") && !used.has(explicit);
  const id = ok ? explicit : `${kind}-${position}`;
  used.add(id);
  return id;
}

/** An HTML block's id (see {@link blockIdFor}). */
export const htmlBlockId = (info: string, position: number, used: Set<string>) => blockIdFor("html", info, position, used);

/** The interactive block kind a fence's info string makes, by its first word. */
export function blockKindOf(info: string): BlockKind | null {
  const word = (info.trim().split(/\s+/)[0] ?? "").toLowerCase();
  return word === "html" || word === "app" ? word : null;
}

/** Whether a fence's info string makes it an HTML block: its first word is `html`. */
export const isHtmlInfo = (info: string) => blockKindOf(info) === "html";

/** What an app block's body names: exactly `{"app": "<id>"}`, optionally with
 *  `"snapshot": true|false`; anything else is plain code, as in `notes/publish.rs`. */
export function appFenceBody(body: string): { appId: string; snapshot: boolean } | null {
  let value: unknown;
  try {
    value = JSON.parse(body.trim());
  } catch {
    return null;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (Object.keys(record).some(key => key !== "app" && key !== "snapshot")) return null;
  if (typeof record.app !== "string" || !APP_ID.test(record.app)) return null;
  if (record.snapshot !== undefined && typeof record.snapshot !== "boolean") return null;
  return { appId: record.app, snapshot: record.snapshot === true };
}

/** A personal app id: kebab-case, at most 40 characters (`apps/manifest.rs`). */
const APP_ID = /^(?=.{1,40}$)[a-z0-9]+(?:-[a-z0-9]+)*$/;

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
  const blocks: HtmlCount = { interactive: options.interactive ?? false, position: 0, apps: 0, used: new Set() };
  return splitLines(markdown.replaceAll("\r\n", "\n").split("\n"), options.notices ?? true, blocks);
}

/** The one HTML block a page is made of, or null when it holds anything else. */
export function onlyHtmlBlock(pieces: readonly BundlePiece[]): Extract<BundlePiece, { kind: "html" }> | null {
  const [piece] = pieces;
  return pieces.length === 1 && piece?.kind === "html" ? piece : null;
}

interface HtmlCount {
  interactive: boolean;
  /** HTML fences seen so far. */
  position: number;
  /** App fences seen so far. */
  apps: number;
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
      } else if (lang === THEME_FENCE) {
        flush();
        pieces.push({ kind: "theme", body });
      } else if (blocks.interactive && lang === "html" && isHtmlInfo(info)) {
        flush();
        blocks.position += 1;
        pieces.push({ kind: "html", blockId: htmlBlockId(info, blocks.position, blocks.used), html: body });
      } else if (blocks.interactive && lang === "app" && blockKindOf(info) === "app") {
        // Counted and given its id even when its body is not an app, as `notes/publish.rs` does.
        blocks.apps += 1;
        const blockId = blockIdFor("app", info, blocks.apps, blocks.used);
        const app = appFenceBody(body);
        if (app) {
          flush();
          pieces.push({ kind: "app", blockId, ...app });
        } else {
          text.push(...lines.slice(index, Math.min(end + 1, lines.length)));
        }
      } else if (notices && (lang === "html" || lang === "app")) {
        flush();
        // Counted exactly as the interactive branches count, so the ids match.
        let blockId: string | undefined;
        if (lang === "html" && isHtmlInfo(info)) {
          blocks.position += 1;
          blockId = htmlBlockId(info, blocks.position, blocks.used);
        } else if (lang === "app" && blockKindOf(info) === "app") {
          blocks.apps += 1;
          blockId = blockIdFor("app", info, blocks.apps, blocks.used);
        }
        pieces.push(blockId === undefined ? { kind: "notice", block: lang } : { kind: "notice", block: lang, blockId });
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

/** The key of a piece that runs a block, or holds one: the block's own id. */
function blockKey(piece: BundlePiece): string | null {
  if (piece.kind === "html" || piece.kind === "app") return `${piece.kind}-${piece.blockId}`;
  if (piece.kind !== "toggle") return null;
  const held = piece.pieces.map(blockKey).find(key => key !== null);
  return held ? `toggle-${held}` : null;
}

/** React keys for a page's pieces. An iframe reloads when it is remounted or
 *  moved, so a block keeps its key and the rest is keyed after the block above
 *  it: words added on either side of a block leave it where it is. */
export function pieceKeys(pieces: BundlePiece[]): string[] {
  let above = "start";
  let nth = 0;
  return pieces.map(piece => {
    const block = blockKey(piece);
    if (block === null) return `${above}/${piece.kind}-${nth++}`;
    above = block;
    nth = 0;
    return block;
  });
}

/** A theme block nobody can draw, as the code block it is. */
export const themeCode = (body: string) => `\`\`\`json\n${body}\n\`\`\``;
