import { createContext, memo, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Dialog, DialogPopup } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Tip } from "@/components/ui/tooltip";
import { Check, Copy, Info, KeyRound, Lightbulb, Maximize2, MessageSquareWarning, Minimize2, OctagonAlert, TriangleAlert } from "lucide-react";
import type Katex from "katex";
import { COLORIZE_DEBOUNCE_MS, colorizeCode, escapeHtml, normalizeLang } from "./highlight";
import { isExternalUrl } from "../externalLinks";
import { parseNoteLink } from "../noteLinks";
import { isAppArtifactLink } from "../artifactLinks";
import { ClampedText } from "./ClampedText";
import { DiagramFigure, isValidDiagramSpec, type DiagramSpec } from "./DiagramFigure";
import { ExpandButton, VisualFullscreen } from "./VisualFullscreen";
import { StoragePlanCard } from "./StoragePlanCard";
import { useInViewport } from "./useInViewport";
import { drawnDiagrams } from "../drawnDiagrams";
import { currentAppearance, namedAppearance, useAppearance, useDarkTheme } from "../appearance";
import { SNAPSHOT_FENCE, splitSnapshot } from "../diskSpace";
import { NOTES_CONTEXT_FENCE, splitNotesContext } from "../notesBrief";
import { placeholderReference, SECRET_PLACEHOLDER } from "../apiKeys";
import { RunButton } from "./RunInTerminal";
import { BlockAction } from "@/components/ui/block-action";
import { Skeleton, SkeletonRegion } from "@/components/ui/skeleton";

/** T3 Code's names, by which the CSS of a theme finds a message and its code (src/themes/wornCss.ts). */
// oxlint-disable-next-line shadcn/no-unknown-classes -- names for a theme's CSS to match; Bridge styles nothing by them
const THEME_HOOKS = { text: "chat-markdown", code: "chat-markdown-codeblock" } as const;

type Block =
  /** `closed` is false while a streaming fence still lacks its closing line. */
  | { kind: "code"; lang: string; body: string; closed: boolean }
  | { kind: "diagram"; spec: string }
  | { kind: "mermaid"; code: string }
  | { kind: "storage-plan"; body: string }
  | { kind: "math"; tex: string }
  | { kind: "html"; html: string }
  | { kind: "heading"; level: number; text: string }
  | { kind: "list"; ordered: boolean; start: number; items: ListItem[] }
  | { kind: "quote"; blocks: Block[]; alert?: AlertKind }
  | { kind: "rule" }
  | { kind: "table"; header: string[]; rows: string[][] }
  | { kind: "para"; text: string };

/** One list item: its own line of text and any list nested under it. */
type ListItem = { text: string; children: Block[] };

/** GitHub's alert callouts: a quote whose first line is `[!NOTE]` and so on. */
export type AlertKind = "note" | "tip" | "important" | "warning" | "caution";
const ALERT_LINE = /^\[!(note|tip|important|warning|caution)\]\s*$/i;

const LIST_LINE = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
const indentOf = (line: string) => (/^[ \t]*/.exec(line)?.[0] ?? "").replace(/\t/g, "    ").length;
const opensBlock = (trimmed: string) => trimmed.startsWith("```") || trimmed.startsWith("$$");

/**
 * A list starting at `start`, with deeper-indented markers nested under the
 * item above them. An ordered list keeps its first number: a list split by a
 * nested bullet or a blank line used to restart at 1, so "1. 2. 3." read
 * "1. 1. 1.". A blank line only ends the list when what follows is not more of
 * it.
 */
function parseList(lines: string[], start: number): { block: Block; next: number } {
  const first = LIST_LINE.exec(lines[start])!;
  const base = indentOf(first[1]);
  const ordered = /\d/.test(first[2]);
  const items: ListItem[] = [];
  let index = start;
  while (index < lines.length) {
    const line = lines[index];
    if (!line.trim()) {
      let ahead = index + 1;
      while (ahead < lines.length && !lines[ahead].trim()) ahead += 1;
      const next = lines[ahead];
      const marker = next === undefined ? null : LIST_LINE.exec(next);
      const continues = next !== undefined && !opensBlock(next.trim()) && (marker
        ? indentOf(next) > base + 1 || (indentOf(next) >= base && /\d/.test(marker[2]) === ordered)
        : indentOf(next) > base + 1 && items.length > 0);
      if (!continues) break;
      index = ahead;
      continue;
    }
    const marker = LIST_LINE.exec(line);
    const indent = indentOf(line);
    if (marker && indent < base) break;
    if (marker && indent <= base + 1) {
      if (/\d/.test(marker[2]) !== ordered) break;
      items.push({ text: marker[3], children: [] });
      index += 1;
      continue;
    }
    if (marker && items.length) {
      const nested = parseList(lines, index);
      items[items.length - 1].children.push(nested.block);
      index = nested.next;
      continue;
    }
    // A wrapped line of the item above.
    if (items.length && indent > base && !opensBlock(line.trim())) {
      const last = items[items.length - 1];
      if (last.children.length) break;
      last.text += ` ${line.trim()}`;
      index += 1;
      continue;
    }
    break;
  }
  return { block: { kind: "list", ordered, start: ordered ? Number.parseInt(first[2], 10) : 1, items }, next: index };
}

/** Split a `| a | b |` row into trimmed cells, honoring escaped pipes (`\|`)
 *  and escaped backslashes (`\\`) outside code spans. */
function splitTableRow(line: string): string[] {
  const trimmed = line.trim();
  const cells: string[] = [];
  let current = "";
  let index = trimmed.startsWith("|") ? 1 : 0;
  let endedWithPipe = false;
  let inCode = false;
  while (index < trimmed.length) {
    const ch = trimmed[index];
    if (ch === "`") {
      inCode = !inCode;
      current += ch;
      index += 1;
      endedWithPipe = false;
      continue;
    }
    if (ch === "\\") {
      const next = trimmed[index + 1];
      if (next === "|") {
        current += "|";
        index += 2;
        endedWithPipe = false;
        continue;
      }
      if (next === "\\") {
        current += inCode ? "\\\\" : "\\";
        index += 2;
        endedWithPipe = false;
        continue;
      }
    }
    if (ch === "|") {
      cells.push(current.trim());
      current = "";
      index += 1;
      endedWithPipe = true;
      continue;
    }
    current += ch;
    index += 1;
    endedWithPipe = false;
  }
  if (!endedWithPipe) cells.push(current.trim());
  return cells;
}

// A GFM header-separator row: cells of only dashes, with optional `:` alignment markers.
const TABLE_SEPARATOR = /^\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?$/;

function isTableRow(line: string): boolean {
  return line.includes("|");
}

export type RichFenceKind = "diagram" | "mermaid" | "math" | "html";

/** The figure a fence's info string asks for, or null for plain code. Chat and
 *  the notes editor both read fences through this one table. The first word
 *  names it, as CommonMark reads an info string: ```` ```html id=calc ```` is
 *  an HTML block whose id is `calc`. */
export function richFenceKind(lang: string): RichFenceKind | null {
  const key = (lang.trim().split(/\s/, 1)[0] ?? "").toLowerCase();
  if (key === "diagram" || key === "mermaid" || key === "html") return key;
  if (key === "math" || key === "latex" || key === "tex") return "math";
  return null;
}

/** Classify a fenced block by its info string into a rich-content block
 *  kind. Without rich fences every fence is code, as GitHub and Slack show
 *  it: a preview of text bound elsewhere must not run chat-only widgets. */
function fencedBlock(lang: string, body: string, closed: boolean, richFences = true): Block {
  if (!richFences) return { kind: "code", lang, body, closed };
  if (lang.trim().toLowerCase() === "storage-plan") return { kind: "storage-plan", body };
  const kind = richFenceKind(lang);
  if (kind === "diagram") return { kind, spec: body };
  if (kind === "mermaid") return { kind, code: body };
  if (kind === "math") return { kind, tex: body };
  if (kind === "html") return { kind, html: body };
  return { kind: "code", lang, body, closed };
}

export function splitBlocks(source: string, { richFences = true }: { richFences?: boolean } = {}): Block[] {
  return parseBlocks(source.replaceAll("\r\n", "\n"), richFences).blocks;
}

/** The blocks of `source`, and the offset each one starts at. */
function parseBlocks(source: string, richFences: boolean): { blocks: Block[]; starts: number[] } {
  const blocks: Block[] = [];
  const starts: number[] = [];
  const lines = source.split("\n");
  let index = 0;
  let offset = 0;
  let counted = 0;
  while (index < lines.length) {
    const line = lines[index];
    const trimmed = line.trim();
    if (!trimmed) { index += 1; continue; }
    // Every pass from here on adds exactly one block.
    while (counted < index) { offset += lines[counted].length + 1; counted += 1; }
    starts.push(offset);
    const fence = trimmed.match(/^```(\S*)/);
    if (fence) {
      const body: string[] = [];
      index += 1;
      while (index < lines.length && !lines[index].trim().startsWith("```")) { body.push(lines[index]); index += 1; }
      const closed = index < lines.length;
      index += 1;
      blocks.push(fencedBlock(fence[1] ?? "", body.join("\n"), closed, richFences));
      continue;
    }
    if (trimmed.startsWith("$$")) {
      const single = trimmed.match(/^\$\$(.+?)\$\$$/);
      if (single) { blocks.push({ kind: "math", tex: single[1].trim() }); index += 1; continue; }
      const body: string[] = [];
      const head = trimmed.slice(2);
      if (head) body.push(head);
      index += 1;
      while (index < lines.length && !lines[index].trim().endsWith("$$")) { body.push(lines[index]); index += 1; }
      if (index < lines.length) {
        const tail = lines[index].trim().slice(0, -2);
        if (tail) body.push(tail);
        index += 1;
      }
      blocks.push({ kind: "math", tex: body.join("\n").trim() });
      continue;
    }
    const heading = trimmed.match(/^(#{1,6})\s+(.*)$/);
    if (heading) { blocks.push({ kind: "heading", level: heading[1].length, text: heading[2] }); index += 1; continue; }
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) { blocks.push({ kind: "rule" }); index += 1; continue; }
    if (/^>\s?/.test(trimmed)) {
      const quote: string[] = [];
      while (index < lines.length && /^>\s?/.test(lines[index].trim())) { quote.push(lines[index].trim().replace(/^>\s?/, "")); index += 1; }
      // A quote holds blocks of its own: release notes quote whole headings
      // and lists, and a GitHub alert is a quote that names its kind first.
      const alert = ALERT_LINE.exec(quote[0] ?? "")?.[1]?.toLowerCase() as AlertKind | undefined;
      blocks.push({ kind: "quote", blocks: splitBlocks((alert ? quote.slice(1) : quote).join("\n"), { richFences }), ...(alert ? { alert } : {}) });
      continue;
    }
    if (isTableRow(trimmed) && index + 1 < lines.length && TABLE_SEPARATOR.test(lines[index + 1].trim()) && isTableRow(lines[index + 1].trim())) {
      const header = splitTableRow(trimmed);
      index += 2;
      const rows: string[][] = [];
      while (index < lines.length && isTableRow(lines[index].trim())) { rows.push(splitTableRow(lines[index])); index += 1; }
      blocks.push({ kind: "table", header, rows });
      continue;
    }
    const bullet = /^[-*+]\s+/; const numbered = /^\d+[.)]\s+/;
    if (bullet.test(trimmed) || numbered.test(trimmed)) {
      const list = parseList(lines, index);
      blocks.push(list.block);
      index = list.next;
      continue;
    }
    const para: string[] = [trimmed];
    index += 1;
    while (index < lines.length) {
      const current = lines[index].trim();
      const startsTable = isTableRow(current) && index + 1 < lines.length && TABLE_SEPARATOR.test(lines[index + 1].trim()) && isTableRow(lines[index + 1].trim());
      if (!current || current.startsWith("```") || current.startsWith("$$") || /^(#{1,6})\s+/.test(current) || bullet.test(current) || numbered.test(current) || /^>\s?/.test(current) || startsTable) break;
      para.push(current); index += 1;
    }
    blocks.push({ kind: "para", text: para.join("\n") });
  }
  return { blocks, starts };
}

/**
 * `splitBlocks` for text that grows at its end. A block reads only its own
 * lines and the first line of the next block, which tells it where to stop. So
 * growth can change the last block and, while that first line is incomplete,
 * the one before it. Blocks whose source stands keep the same object.
 */
export function createBlockSplitter(richFences = true): { split: (text: string) => Block[] } {
  let held: { source: string; blocks: Block[]; starts: number[] } = { source: "", blocks: [], starts: [] };
  return {
    split(text) {
      const source = text.replaceAll("\r\n", "\n");
      if (source === held.source) return held.blocks;
      const previous = held;
      let kept = Math.max(0, previous.blocks.length - 2);
      if (kept > 0 && !source.startsWith(previous.source.slice(0, previous.starts[kept]))) kept = 0;
      const from = kept > 0 ? previous.starts[kept] : 0;
      const tail = parseBlocks(source.slice(from), richFences);
      const starts = [...previous.starts.slice(0, kept), ...tail.starts.map(start => start + from)];
      const blocks = [...previous.blocks.slice(0, kept), ...tail.blocks.map((block, index) => {
        const at = kept + index;
        const same = at < previous.blocks.length
          && source.slice(starts[at], starts[at + 1]) === previous.source.slice(previous.starts[at], previous.starts[at + 1]);
        return same ? previous.blocks[at] : block;
      })];
      held = { source, blocks, starts };
      return blocks;
    },
  };
}

// ── File links out of prose ────────────────────────────────────────────────
// A conversation names files constantly — in tool rows, in assistant prose,
// in the user's own @mentions. When a host provides the workspace's file list
// and an opener, those names become live links into the Code pane; when it
// does not (previews, worker feeds), the same text renders inert. Resolution
// is exact-match against real paths: a dead link is worse than none.

export type FileLinks = {
  has: (path: string) => boolean;
  open: (path: string, line?: number) => void;
};

export const FileLinkContext = createContext<FileLinks | null>(null);

/** A workspace-relative path with at least one directory and an extension,
 *  optionally suffixed :line. */
const FILE_REF = /^([\w~@.-]+(?:\/[\w~@.-]+)+)(?::(\d+))?$/;

export function parseFileRef(text: string, links: FileLinks | null): { path: string; line?: number } | undefined {
  if (!links) return undefined;
  const match = FILE_REF.exec(text);
  if (!match || !links.has(match[1])) return undefined;
  return { path: match[1], line: match[2] === undefined ? undefined : Number(match[2]) };
}

function InlineCode({ text }: { text: string }) {
  const links = useContext(FileLinkContext);
  const ref = parseFileRef(text, links);
  if (!ref) return <code>{text}</code>;
  return <Button
    variant="ghost"
    size="inline"
    onClick={() => links!.open(ref.path, ref.line)}
    aria-label={`Open ${ref.path} in Files`}
    tooltip={`Open ${ref.path} in Files`}
    className="max-w-full"
  ><code className="min-w-0 whitespace-normal text-left">{text}</code></Button>;
}

const MENTION = /(@[\w~@./-]+)/g;

/** Plain text with live @mentions — the user-bubble renderer, where full
 *  markdown would be wrong but a file name should still be a link. `clamp`
 *  folds the person's own words when they are long; a page folded onto the end
 *  is already one chip, so it stays outside. */
export function MentionText({ text, clamp = false }: { text: string; clamp?: boolean }) {
  const words = (own: string) => clamp ? <ClampedText><TextRun text={own} /></ClampedText> : <TextRun text={own} />;
  // A Storage chat folds what the page measured onto the end of a message.
  // The person wrote the question, not the numbers, so the numbers fold away.
  // The Notes chat does the same with the open page.
  const { text: prose, snapshot } = splitSnapshot(text);
  if (snapshot !== null) return <>{words(prose)}<FoldedContext label="Storage page snapshot" fence={SNAPSHOT_FENCE} series="bg-ctx-1" body={snapshot} /></>;
  const { text: asked, context } = splitNotesContext(text);
  if (context !== null) return <>{words(asked)}<FoldedContext label="Notes page" fence={NOTES_CONTEXT_FENCE} series="bg-ctx-2" body={context} /></>;
  return words(text);
}

/** What a page attached to a message, folded into a chip the person can open. */
function FoldedContext({ label, fence, series, body }: { label: string; fence: string; series: string; body: string }) {
  return <details className="mt-1.5 text-caption text-muted-foreground">
    <summary className="cursor-pointer list-none select-none rounded-full border border-border px-2 py-0.5 text-caption marker:hidden hover:text-foreground">
      <span aria-hidden="true" className={`mr-1 inline-block size-1.5 rounded-full align-middle ${series}`} />{label}
    </summary>
    <pre aria-label={fence} className="mt-1.5 max-h-48 overflow-auto whitespace-pre-wrap font-mono text-caption leading-relaxed">{body}</pre>
  </details>;
}

function TextRun({ text }: { text: string }) {
  if (!text.includes("[secret:")) return <MentionRun text={text} />;
  return <>{text.split(SECRET_PLACEHOLDER).filter(part => part !== "").map((part, index) => {
    const reference = placeholderReference(part);
    return reference ? <KeyChip key={index} reference={reference} /> : <MentionRun key={index} text={part} />;
  })}</>;
}

/** A key Bridge kept out of the chat. The agent holds this placeholder and
 *  can use the key only on the sites allowed for it; the value never left
 *  Bridge. A saved key shows its name, a pasted one just "API key". */
function KeyChip({ reference }: { reference: string }) {
  const name = reference.startsWith("sec_") ? "API key" : reference;
  return <Tip label={`Bridge kept this key out of the chat. The agent sees only [secret:${reference}] and can use it on the sites allowed in Settings, Permissions, API keys.`}><span
    role="img"
    aria-label={`${name}, kept by Bridge`}
    className="mx-0.5 inline-flex items-baseline gap-1 rounded-md border border-border bg-foreground/[0.04] px-1.5 font-mono text-caption text-muted-foreground"
  ><KeyRound size={10} aria-hidden="true" className="self-center" />{name}</span></Tip>;
}

function MentionRun({ text }: { text: string }) {
  const links = useContext(FileLinkContext);
  if (!links || !text.includes("@")) return <>{text}</>;
  const parts = text.split(MENTION).filter(part => part !== "");
  return <>{parts.map((part, index) => {
    if (part.startsWith("@") && links.has(part.slice(1))) {
      const path = part.slice(1);
      return <Tip key={index} label={`Open ${path} in Files`}><Button
        variant="link"
        size="inline"
        onClick={() => links.open(path)}
        aria-label={`Open ${path} in Files`}
        className="max-w-full"
      ><span className="min-w-0 whitespace-normal text-left">{part}</span></Button></Tip>;
    }
    return <span key={index}>{part}</span>;
  })}</>;
}

// Inline tokens, in priority order: code span, \(math\), $math$, bold, italic,
// link, bare URL.
// The $…$ pattern requires non-space just inside both delimiters and forbids a
// trailing digit, so ordinary prose ("costs $5 and $10") is not misread as math.
// The bare URL is last and only wins where nothing else opens earlier: `split`
// takes the leftmost match, and a code span or a `[text](url)` both begin
// before the scheme does. Its tail excludes sentence punctuation, so
// "see https://x.dev." links the address and leaves the full stop as prose.
const INLINE = /(`[^`]+`|\\\([^\n]*?\\\)|\$(?![\s$])(?:[^\n$]*?[^\s$])?\$(?!\d)|~~[^~\n]+~~|\*\*[^*]+\*\*|\*[^*\n]+\*|\[[^\]]+\]\([^)\s]+\)|https?:\/\/[^\s<>"'`]*[^\s<>"'`.,;:!?)\]}])/g;
/** One whole bare URL and nothing else — what a token has to be to become a link. */
const BARE_URL_ONLY = /^https?:\/\/[^\s<>"'`]*[^\s<>"'`.,;:!?)\]}]$/;

// KaTeX is fetched the first time a chat shows math, not at startup: it was
// ~260 kB of the startup bundle, parsed and kept in memory by every window,
// and most chats never render an equation.
let katex: typeof Katex | null = null;
let katexLoading: Promise<void> | null = null;

/** Load the math renderer. Resolves at once when it is already loaded. */
export function loadMath(): Promise<void> {
  katexLoading ??= import("katex").then(module => { katex = module.default; });
  return katexLoading;
}

/** Render a LaTeX string to KaTeX HTML, or null if it cannot be parsed or the
 *  renderer has not loaded yet (see `loadMath`). */
export function renderMathToHtml(tex: string, displayMode: boolean): string | null {
  if (!katex) return null;
  try {
    return katex.renderToString(tex, { displayMode, throwOnError: true, trust: false, output: "htmlAndMathml" });
  } catch {
    return null;
  }
}

/** Whether the math renderer is loaded, loading it on first use. */
function useMathReady(): boolean {
  const [ready, setReady] = useState(() => katex !== null);
  useEffect(() => {
    if (ready) return;
    let live = true;
    void loadMath().then(() => { if (live) setReady(true); }, () => undefined);
    return () => { live = false; };
  }, [ready]);
  return ready;
}

/** Inline math's place while KaTeX loads: a bar about as wide as the formula, its source kept for screen readers. */
function MathPending({ tex }: { tex: string }) {
  const width = tex.length <= 6 ? "w-8" : tex.length <= 16 ? "w-16" : tex.length <= 32 ? "w-28" : "w-40";
  return <span data-math-pending="">
    <Skeleton className={`inline-block h-[0.9em] ${width} align-middle`} />
    <span className="sr-only">{tex}</span>
  </span>;
}

function InlineMath({ tex }: { tex: string }) {
  const ready = useMathReady();
  const html = useMemo(() => ready ? renderMathToHtml(tex, false) : null, [ready, tex]);
  if (!ready) return <MathPending tex={tex} />;
  if (html == null) return <code>{tex}</code>;
  return <span dangerouslySetInnerHTML={{ __html: html }} />;
}

/** Shared copy-to-clipboard state for rich blocks. */
export function useCopy(text: string, resetMs = 1400) {
  const [copied, setCopied] = useState(false);
  const copy = () => {
    void navigator.clipboard?.writeText(text).then(() => { setCopied(true); window.setTimeout(() => setCopied(false), resetMs); });
  };
  return { copied, copy };
}

export function CopyButton({ text, floating = false, className }: { text: string; floating?: boolean; className?: string }) {
  const { copied, copy } = useCopy(text);
  return (
    <BlockAction floating={floating} className={className} onClick={copy} aria-label={copied ? "Copied" : "Copy"}>
      {copied ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
      {copied ? "Copied" : "Copy"}
    </BlockAction>
  );
}

function MathBlock({ tex }: { tex: string }) {
  const ready = useMathReady();
  const html = useMemo(() => ready ? renderMathToHtml(tex, true) : null, [ready, tex]);
  // Not loaded yet is not a parse error: hold the formula's place until KaTeX arrives.
  // oxlint-disable-next-line shadcn/no-arbitrary-values -- prose spacing in em, like the rendered block it stands in for
  if (!ready) return <SkeletonRegion label="Rendering math" className="my-[0.9em] flex justify-center"><Skeleton className="h-10 w-2/3" /></SkeletonRegion>;
  if (html == null) {
    return <pre className="my-[0.6em] overflow-x-auto rounded-panel border border-destructive/30 bg-destructive/10 px-3 py-2 text-destructive"><code>{tex}</code></pre>;
  }
  return (
    <div className="rich-block my-[0.9em]">
      <CopyButton text={tex} floating />
      <div className="overflow-x-auto py-0.5 text-foreground" dangerouslySetInnerHTML={{ __html: html }} />
    </div>
  );
}

function renderInline(text: string, allowLinks = true): React.ReactNode[] {
  return text.split(INLINE).filter(part => part !== "").map((part, index) => {
    if (part.startsWith("`") && part.endsWith("`") && part.length > 2) return <InlineCode key={index} text={part.slice(1, -1)} />;
    if (part.startsWith("\\(") && part.endsWith("\\)") && part.length > 4) return <InlineMath key={index} tex={part.slice(2, -2)} />;
    if (part.startsWith("$") && part.endsWith("$") && part.length > 2) return <InlineMath key={index} tex={part.slice(1, -1)} />;
    if (part.startsWith("~~") && part.endsWith("~~") && part.length > 4) return <del key={index}>{renderInline(part.slice(2, -2), allowLinks)}</del>;
    if (part.startsWith("**") && part.endsWith("**") && part.length > 4) return <strong key={index}>{renderInline(part.slice(2, -2), allowLinks)}</strong>;
    if (part.startsWith("*") && part.endsWith("*") && part.length > 2) return <em key={index}>{renderInline(part.slice(1, -1), allowLinks)}</em>;
    const link = part.match(/^\[([^\]]+)\]\(([^)\s]+)\)$/);
    // A link only renders as an anchor when `externalLinks` would claim it
    // (http(s), mailto, or a notes page link).
    // Its click interceptor only hijacks `http(s)`/`mailto`; any other scheme
    // keeps the webview's default action, and the Tauri webview sets no CSP,
    // so a `javascript:` href in agent- or GitHub-authored markdown would run
    // in-app. Anything else keeps its label as text.
    if (link && allowLinks) {
      // Link labels may themselves be a URL (GitHub's normalizer emits this
      // shape). Keep their inline formatting without creating a nested anchor.
      if (isExternalUrl(link[2])) return <a key={index} href={link[2]} target="_blank" rel="noreferrer">{renderInline(link[1], false)}</a>;
      // A notes page or a shared page's app link: the interceptor opens it
      // inside Bridge, never a browser.
      if (parseNoteLink(link[2]) || isAppArtifactLink(link[2])) return <a key={index} href={link[2].trim()} data-note-link="">{renderInline(link[1], false)}</a>;
      return <span key={index}>{renderInline(link[1], false)}</span>;
    }
    // A URL an agent typed as prose is still a link the reader means to follow.
    // It goes through the same click interceptor as a written-out one, so a
    // GitHub address gets the same choice of where to open. The pattern admits
    // only `http(s)`, so it is already inside the gate above rather than a way
    // around it.
    if (allowLinks && BARE_URL_ONLY.test(part)) return <a key={index} href={part} target="_blank" rel="noreferrer">{part}</a>;
    return <TextRun key={index} text={part} />;
  });
}

function CodeBlock({ lang, body, closed = true }: { lang: string; body: string; closed?: boolean }) {
  // `html` is derived at render time, not reset by an effect: an effect only
  // runs after commit, so for one real paint a naive `useEffect`-driven reset
  // would show the *previous* block's coloured HTML under the *new* body.
  // Comparing the cache against the current props keeps that impossible —
  // the very first render after a change already falls back to plain.
  const [cache, setCache] = useState<{ body: string; lang: string; html: string } | null>(null);
  const html = cache && cache.body === body && cache.lang === lang ? cache.html : escapeHtml(body);
  // A long chat can hold dozens of fences, all mounted when the reader jumps
  // into older history. Only the ones that reach the viewport are worth a
  // tokenization pass; the rest stay plain until they are scrolled to.
  const [blockRef, visible] = useInViewport<HTMLDivElement>();

  useEffect(() => {
    if (!visible) return;
    let live = true;
    // Debounced: see `COLORIZE_DEBOUNCE_MS` — a streaming reply re-renders
    // this on every delta, and a still-growing fence shouldn't schedule a
    // tokenization pass for every intermediate length.
    const timer = window.setTimeout(() => {
      void colorizeCode(body, lang).then(result => { if (live) setCache({ body, lang, html: result }); });
    }, COLORIZE_DEBOUNCE_MS);
    return () => { live = false; window.clearTimeout(timer); };
  }, [body, lang, visible]);
  const label = normalizeLang(lang) || lang.toLowerCase() || "text";
  return (
    <div ref={blockRef} className={`code-block ${THEME_HOOKS.code}`}>
      <div className="code-block-header">
        <span className="code-block-lang">{label}</span>
        <div className="flex items-center gap-0.5">
          <RunButton lang={lang} body={body} closed={closed} />
          <CopyButton text={body} />
        </div>
      </div>
      <pre><code className="stx" dangerouslySetInnerHTML={{ __html: html }} /></pre>
    </div>
  );
}

function DiagramBlock({ spec }: { spec: string }) {
  const parsed = useMemo<DiagramSpec | null>(() => {
    try {
      const value: unknown = JSON.parse(spec);
      return isValidDiagramSpec(value) ? value : null;
    } catch {
      return null;
    }
  }, [spec]);
  const [fullscreen, setFullscreen] = useState(false);

  if (!parsed) {
    return (
      <div className="my-[0.8em]">
        <div className="mb-[0.35em] text-xs text-warning">Could not render this diagram — showing its source.</div>
        <CodeBlock lang="diagram" body={spec} />
      </div>
    );
  }
  return (
    <div className="rich-block my-[0.9em]">
      <div className="rich-block-actions">
        <CopyButton text={spec} floating />
        <ExpandButton onClick={() => setFullscreen(true)} />
      </div>
      <DiagramFigure spec={parsed} />
      <VisualFullscreen open={fullscreen} onClose={() => setFullscreen(false)} label="diagram">
        {/* The same figure, not a copy: the overlay only changes the width it
            is laid out at, so nothing about the drawing can drift. */}
        <DiagramFigure spec={parsed} />
      </VisualFullscreen>
    </div>
  );
}

const useIsomorphicLayoutEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;

let mermaidSequence = 0;

/** The narrowest readable render of a Mermaid drawing: `containerWidth /
 *  viewBoxWidth`, floored at 0.75. Below the floor the drawing keeps 75% of
 *  its natural size and scrolls horizontally instead of shrinking into dust
 *  (issue #1028: a wide `flowchart LR` in a PR description hit 6px text in
 *  the 440px dock). */
export const MERMAID_MIN_SCALE = 0.75;

export function mermaidClamp(containerWidth: number, viewBoxWidth: number): { width: number; clamped: boolean } {
  if (!Number.isFinite(containerWidth) || !Number.isFinite(viewBoxWidth) || containerWidth <= 0 || viewBoxWidth <= 0) {
    return { width: 0, clamped: false };
  }
  if (containerWidth / viewBoxWidth >= MERMAID_MIN_SCALE) return { width: containerWidth, clamped: false };
  return { width: Math.round(viewBoxWidth * MERMAID_MIN_SCALE), clamped: true };
}

/** Mermaid's own light or dark drawing, or one in the colors of the theme on screen. */
export function mermaidColors(dark: boolean, themed: boolean): { theme: "dark" | "default" } | { theme: "base"; themeVariables: Record<string, string | boolean> } {
  if (!themed) return { theme: dark ? "dark" : "default" };
  const css = getComputedStyle(document.documentElement);
  const read = (name: string) => css.getPropertyValue(name).trim();
  const [canvas, box, soft, ink, line] = [read("--background"), read("--secondary"), read("--muted"), read("--foreground"), read("--muted-foreground")];
  return {
    theme: "base",
    themeVariables: {
      darkMode: dark, background: canvas, mainBkg: box, primaryColor: box, primaryTextColor: ink, primaryBorderColor: line, secondaryColor: soft, secondaryTextColor: ink, secondaryBorderColor: line,
      tertiaryColor: read("--card"), tertiaryTextColor: ink, tertiaryBorderColor: line, lineColor: line, textColor: ink, nodeTextColor: ink, titleColor: ink, edgeLabelBackground: canvas, clusterBkg: read("--card"), clusterBorder: line,
      noteBkgColor: soft, noteTextColor: ink, noteBorderColor: line, actorBkg: box, actorTextColor: ink, actorBorder: line, labelBoxBkgColor: box, labelTextColor: ink, loopTextColor: ink, signalColor: ink, signalTextColor: ink,
    },
  };
}

function MermaidBlock({ code }: { code: string }) {
  const colors = useAppearance();
  const [rendered, setRendered] = useState<{ code: string; svg: string } | null>(() => {
    const svg = drawnDiagrams.get(code, colors);
    return svg === undefined ? null : { code, svg };
  });
  const [failed, setFailed] = useState<{ code: string; colors: string } | null>(null);
  const [fullscreen, setFullscreen] = useState(false);
  const [containerWidth, setContainerWidth] = useState(0);
  // Unique across every root, which `useId` is not, and valid in a selector.
  const [id] = useState(() => `bridge-mermaid-${++mermaidSequence}`);
  const holder = useRef<HTMLDivElement>(null);

  // Before paint: a wide drawing takes its clamped height in its first frame.
  useIsomorphicLayoutEffect(() => {
    const element = holder.current;
    if (!element) return;
    const measure = () => setContainerWidth(element.clientWidth);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [rendered?.svg]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const drawn = drawnDiagrams.get(code, colors);
      if (drawn !== undefined) {
        setRendered(previous => previous?.code === code && previous.svg === drawn ? previous : { code, svg: drawn });
        return;
      }
      try {
        const mermaid = (await import("mermaid")).default;
        await mermaid.parse(code);
        if (cancelled) return;
        // Read as late as possible, and with nothing awaited before the
        // drawing starts: every diagram on the page shares this one setting.
        const drawnIn = namedAppearance();
        const [mode, , palette] = currentAppearance().split(" ");
        mermaid.initialize({ startOnLoad: false, ...mermaidColors(mode === "dark", !!palette), securityLevel: "strict" });
        const result = await mermaid.render(id, code);
        // Another diagram may have set other colors while this one was drawn.
        if (drawnIn !== null && namedAppearance() === drawnIn) drawnDiagrams.set(code, drawnIn, result.svg);
        if (!cancelled) setRendered({ code, svg: result.svg });
      } catch {
        if (!cancelled) setFailed({ code, colors });
      }
    })();
    return () => { cancelled = true; };
  }, [code, colors, id]);

  if (failed?.code === code && failed.colors === colors) {
    return <div className="my-[0.8em]">
      <div className="mb-[0.35em] text-xs text-warning">Could not render this Mermaid diagram — showing its source.</div>
      <CodeBlock lang="mermaid" body={code} />
    </div>;
  }
  // After a change of colors the old drawing stays until the new one is ready.
  if (rendered?.code !== code) {
    return <SkeletonRegion label="Rendering diagram" className="my-[0.9em]"><Skeleton className="h-40 rounded-card" /></SkeletonRegion>;
  }
  const viewBoxWidth = Number(/viewBox="0 0 ([\d.]+) /.exec(rendered.svg)?.[1]);
  const { width: clampedWidth, clamped } = mermaidClamp(containerWidth, viewBoxWidth);
  return <div className="rich-block my-[0.9em]">
    <div className="rich-block-actions">
      <CopyButton text={code} floating />
      <ExpandButton onClick={() => setFullscreen(true)} />
    </div>
    <div ref={holder}>
      {clamped
        ? <div className="overflow-x-auto" data-mermaid-clamped>
            <div style={{ width: `${clampedWidth}px` }} className="[&_svg]:h-auto [&_svg]:max-w-none [&_svg]:w-full">
              <div role="img" aria-label="Mermaid diagram" dangerouslySetInnerHTML={{ __html: rendered.svg }} />
            </div>
          </div>
        : <div className="flex justify-center overflow-x-auto [&_svg]:h-auto [&_svg]:max-w-full" role="img" aria-label="Mermaid diagram" dangerouslySetInnerHTML={{ __html: rendered.svg }} />}
      {clamped && <p className="mt-1 text-caption text-muted-foreground">Scroll horizontally or expand for the full diagram.</p>}
    </div>
    <VisualFullscreen open={fullscreen} onClose={() => setFullscreen(false)} label="mermaid">
      {/* Mermaid bakes a `max-width` onto its own <svg>; the overlay's canvas
          rule overrides it so the drawing can use the window's width. */}
      <div role="img" aria-label="Mermaid diagram" dangerouslySetInnerHTML={{ __html: rendered.svg }} />
    </VisualFullscreen>
  </div>;
}

// Agent-authored HTML is untrusted. Rendering happens inside a fully sandboxed
// iframe: sandbox="" grants no capabilities (no scripts, no same-origin), which
// is the sole isolation boundary because the Tauri webview sets no CSP.
// The sandboxed document has no stylesheet of its own, so its `color-scheme`
// is pinned to the active theme — that is what makes the UA's default text
// legible on the token background in both modes.
function HtmlBlock({ html }: { html: string }) {
  const dark = useDarkTheme();
  const [fullscreen, setFullscreen] = useState(false);

  useEffect(() => {
    if (!fullscreen) return;
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") setFullscreen(false); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [fullscreen]);

  const frame = (
    <iframe
      className={`w-full flex-1 border-0 bg-background ${dark ? "[color-scheme:dark]" : "[color-scheme:light]"}`}
      title="Rendered HTML"
      sandbox=""
      referrerPolicy="no-referrer"
      srcDoc={html}
    />
  );

  if (fullscreen) {
    return <Dialog open onOpenChange={next => { if (!next) setFullscreen(false); }}>
      <DialogPopup showCloseButton={false} aria-label="HTML preview" className="h-[84dvh] max-w-[calc(100vw-4rem)] overflow-hidden">
        <div className="code-block-header">
          <span className="code-block-lang">html</span>
          <Tip label="Exit fullscreen" shortcut="Esc"><BlockAction onClick={() => setFullscreen(false)} aria-label="Exit fullscreen">
            <Minimize2 size={12} aria-hidden="true" />Close
          </BlockAction></Tip>
        </div>
        {frame}
      </DialogPopup>
    </Dialog>;
  }

  return (
    <div className="html-block my-[0.9em]">
      <div className="code-block-header">
        <span className="code-block-lang">html</span>
        <Tip label="Fullscreen"><BlockAction onClick={() => setFullscreen(true)} aria-label="Fullscreen">
          <Maximize2 size={12} aria-hidden="true" />
          Expand
        </BlockAction></Tip>
      </div>
      {frame}
    </div>
  );
}

/** A rich fence drawn exactly as chat draws it; nothing for plain code. */
export function RichFence({ lang, body }: { lang: string; body: string }) {
  const kind = richFenceKind(lang);
  if (kind === "diagram") return <DiagramBlock spec={body} />;
  if (kind === "mermaid") return <MermaidBlock code={body} />;
  if (kind === "math") return <MathBlock tex={body} />;
  if (kind === "html") return <HtmlBlock html={body} />;
  return null;
}

const ALERTS: Record<AlertKind, { label: string; icon: typeof Info; tone: string }> = {
  note: { label: "Note", icon: Info, tone: "text-muted-foreground" },
  tip: { label: "Tip", icon: Lightbulb, tone: "text-muted-foreground" },
  important: { label: "Important", icon: MessageSquareWarning, tone: "text-foreground" },
  warning: { label: "Warning", icon: TriangleAlert, tone: "text-warning" },
  caution: { label: "Caution", icon: OctagonAlert, tone: "text-destructive" },
};

/** A GitHub alert: a quote that says what kind of aside it is. */
function Alert({ kind, children }: { kind: AlertKind; children: React.ReactNode }) {
  const { label, icon: Icon, tone } = ALERTS[kind];
  return <div role="note" aria-label={label} data-alert={kind} className="my-[0.8em] rounded-lg border border-border bg-muted/40 px-3 py-2">
    <div className={`mb-1 flex items-center gap-1.5 font-medium ${tone}`}><Icon size={13} aria-hidden="true" className="shrink-0" />{label}</div>
    <div data-alert-body="">{children}</div>
  </div>;
}

function renderBlocks(blocks: Block[]): React.ReactNode[] {
  return blocks.map((block, index) => <BlockView key={index} block={block} />);
}

/** One block, redrawn only for a new block object: `createBlockSplitter` keeps the finished ones. */
const BlockView = memo(function BlockView({ block }: { block: Block }) {
  if (block.kind === "code") return <CodeBlock lang={block.lang} body={block.body} closed={block.closed} />;
  if (block.kind === "diagram") return <DiagramBlock spec={block.spec} />;
  if (block.kind === "mermaid") return <MermaidBlock code={block.code} />;
  if (block.kind === "storage-plan") return <StoragePlanCard body={block.body} />;
  if (block.kind === "math") return <MathBlock tex={block.tex} />;
  if (block.kind === "html") return <HtmlBlock html={block.html} />;
  if (block.kind === "heading") {
    const H = (`h${Math.min(block.level, 4)}`) as keyof JSX.IntrinsicElements;
    return <H>{renderInline(block.text)}</H>;
  }
  if (block.kind === "rule") return <hr />;
  if (block.kind === "quote") {
    return block.alert
      ? <Alert kind={block.alert}>{renderBlocks(block.blocks)}</Alert>
      : <blockquote>{renderBlocks(block.blocks)}</blockquote>;
  }
  if (block.kind === "table") {
    return (
      <div className="md-table"><table>
        <thead><tr>{block.header.map((cell, cellIndex) => <th key={cellIndex}>{renderInline(cell)}</th>)}</tr></thead>
        <tbody>
          {block.rows.map((row, rowIndex) => (
            <tr key={rowIndex}>{row.map((cell, cellIndex) => <td key={cellIndex}>{renderInline(cell)}</td>)}</tr>
          ))}
        </tbody>
      </table></div>
    );
  }
  if (block.kind === "list") {
    const items = block.items.map((item, itemIndex) => {
      const task = TASK_ITEM.exec(item.text);
      if (!task) return <li key={itemIndex}>{renderInline(item.text)}{renderBlocks(item.children)}</li>;
      // A GitHub task item, which is also how a note's to-do list exports.
      // Read-only: ticking it here would change nothing anywhere.
      return (
        <li key={itemIndex} className="list-none">
          <Checkbox checked={task[1] !== " "} readOnly aria-label={task[1] === " " ? "Not done" : "Done"} className="-ml-[1.4em] mr-[0.4em] align-[-0.15em]" />
          {renderInline(task[2])}{renderBlocks(item.children)}
        </li>
      );
    });
    return block.ordered
      ? <ol start={block.start === 1 ? undefined : block.start}>{items}</ol>
      : <ul>{items}</ul>;
  }
  return <p>{renderInline(block.text)}</p>;
});

const TASK_ITEM = /^\[([ xX])\]\s+([\s\S]*)$/;

export const Markdown = memo(function Markdown({ text, richFences = true }: { text: string; richFences?: boolean }) {
  const splitter = useMemo(() => createBlockSplitter(richFences), [richFences]);
  const blocks = useMemo(() => splitter.split(text), [splitter, text]);
  return <div className={`md select-text ${THEME_HOOKS.text}`}>{renderBlocks(blocks)}</div>;
});
