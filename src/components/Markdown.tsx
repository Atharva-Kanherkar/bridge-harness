import { createContext, memo, useContext, useEffect, useMemo, useRef, useState } from "react";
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
import { SNAPSHOT_FENCE, splitSnapshot } from "../diskSpace";
import { NOTES_CONTEXT_FENCE, splitNotesContext } from "../notesBrief";
import { placeholderReference, SECRET_PLACEHOLDER } from "../apiKeys";
import { RunButton } from "./RunInTerminal";
import { BlockAction } from "@/components/ui/block-action";
import { Skeleton, SkeletonRegion } from "@/components/ui/skeleton";

type Block =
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

type ListItem = { text: string; children: Block[] };

export type AlertKind = "note" | "tip" | "important" | "warning" | "caution";
const ALERT_LINE = /^\[!(note|tip|important|warning|caution)\]\s*$/i;

const LIST_LINE = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
const indentOf = (line: string) => (/^[ \t]*/.exec(line)?.[0] ?? "").replace(/\t/g, "    ").length;
const opensBlock = (trimmed: string) => trimmed.startsWith("```") || trimmed.startsWith("$$");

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

const TABLE_SEPARATOR = /^\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?$/;

function isTableRow(line: string): boolean {
  return line.includes("|");
}

export type RichFenceKind = "diagram" | "mermaid" | "math" | "html";

export function richFenceKind(lang: string): RichFenceKind | null {
  const key = (lang.trim().split(/\s/, 1)[0] ?? "").toLowerCase();
  if (key === "diagram" || key === "mermaid" || key === "html") return key;
  if (key === "math" || key === "latex" || key === "tex") return "math";
  return null;
}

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
  const blocks: Block[] = [];
  const lines = source.replaceAll("\r\n", "\n").split("\n");
  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    const trimmed = line.trim();
    if (!trimmed) { index += 1; continue; }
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
  return blocks;
}

export type FileLinks = {
  has: (path: string) => boolean;
  open: (path: string, line?: number) => void;
};

export const FileLinkContext = createContext<FileLinks | null>(null);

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
    aria-label={`Open ${ref.path} in the Code pane`}
    tooltip={`Open ${ref.path} in the Code pane`}
  ><code className="whitespace-normal">{text}</code></Button>;
}

const MENTION = /(@[\w~@./-]+)/g;

export function MentionText({ text, clamp = false }: { text: string; clamp?: boolean }) {
  const words = (own: string) => clamp ? <ClampedText><TextRun text={own} /></ClampedText> : <TextRun text={own} />;
  const { text: prose, snapshot } = splitSnapshot(text);
  if (snapshot !== null) return <>{words(prose)}<FoldedContext label="Storage page snapshot" fence={SNAPSHOT_FENCE} series="bg-ctx-1" body={snapshot} /></>;
  const { text: asked, context } = splitNotesContext(text);
  if (context !== null) return <>{words(asked)}<FoldedContext label="Notes page" fence={NOTES_CONTEXT_FENCE} series="bg-ctx-2" body={context} /></>;
  return words(text);
}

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
      return <Tip key={index} label={`Open ${path} in the Code pane`}><Button
        variant="link"
        size="inline"
        onClick={() => links.open(path)}
        aria-label={`Open ${path} in the Code pane`}
      >{part}</Button></Tip>;
    }
    return <span key={index}>{part}</span>;
  })}</>;
}

// "see https://x.dev." links the address and leaves the full stop as prose.
const INLINE = /(`[^`]+`|\\\([^\n]*?\\\)|\$(?![\s$])(?:[^\n$]*?[^\s$])?\$(?!\d)|~~[^~\n]+~~|\*\*[^*]+\*\*|\*[^*\n]+\*|\[[^\]]+\]\([^)\s]+\)|https?:\/\/[^\s<>"'`]*[^\s<>"'`.,;:!?)\]}])/g;
const BARE_URL_ONLY = /^https?:\/\/[^\s<>"'`]*[^\s<>"'`.,;:!?)\]}]$/;

let katex: typeof Katex | null = null;
let katexLoading: Promise<void> | null = null;

export function loadMath(): Promise<void> {
  katexLoading ??= import("katex").then(module => { katex = module.default; });
  return katexLoading;
}

export function renderMathToHtml(tex: string, displayMode: boolean): string | null {
  if (!katex) return null;
  try {
    return katex.renderToString(tex, { displayMode, throwOnError: true, trust: false, output: "htmlAndMathml" });
  } catch {
    return null;
  }
}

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

export function useDarkTheme(): boolean {
  const [dark, setDark] = useState(() => typeof document !== "undefined" && document.documentElement.classList.contains("dark"));
  useEffect(() => {
    const sync = () => setDark(document.documentElement.classList.contains("dark"));
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
    return () => observer.disconnect();
  }, []);
  return dark;
}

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
    if (link && allowLinks) {
      if (isExternalUrl(link[2])) return <a key={index} href={link[2]} target="_blank" rel="noreferrer">{renderInline(link[1], false)}</a>;
      if (parseNoteLink(link[2]) || isAppArtifactLink(link[2])) return <a key={index} href={link[2].trim()} data-note-link="">{renderInline(link[1], false)}</a>;
      return <span key={index}>{renderInline(link[1], false)}</span>;
    }
    if (allowLinks && BARE_URL_ONLY.test(part)) return <a key={index} href={part} target="_blank" rel="noreferrer">{part}</a>;
    return <TextRun key={index} text={part} />;
  });
}

function CodeBlock({ lang, body, closed = true }: { lang: string; body: string; closed?: boolean }) {
  const [cache, setCache] = useState<{ body: string; lang: string; html: string } | null>(null);
  const html = cache && cache.body === body && cache.lang === lang ? cache.html : escapeHtml(body);
  const [blockRef, visible] = useInViewport<HTMLDivElement>();

  useEffect(() => {
    if (!visible) return;
    let live = true;
    const timer = window.setTimeout(() => {
      void colorizeCode(body, lang).then(result => { if (live) setCache({ body, lang, html: result }); });
    }, COLORIZE_DEBOUNCE_MS);
    return () => { live = false; window.clearTimeout(timer); };
  }, [body, lang, visible]);
  const label = normalizeLang(lang) || lang.toLowerCase() || "text";
  return (
    <div ref={blockRef} className="code-block">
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
        <DiagramFigure spec={parsed} />
      </VisualFullscreen>
    </div>
  );
}

let mermaidSequence = 0;

export const MERMAID_MIN_SCALE = 0.75;

export function mermaidClamp(containerWidth: number, viewBoxWidth: number): { width: number; clamped: boolean } {
  if (!Number.isFinite(containerWidth) || !Number.isFinite(viewBoxWidth) || containerWidth <= 0 || viewBoxWidth <= 0) {
    return { width: 0, clamped: false };
  }
  if (containerWidth / viewBoxWidth >= MERMAID_MIN_SCALE) return { width: containerWidth, clamped: false };
  return { width: Math.round(viewBoxWidth * MERMAID_MIN_SCALE), clamped: true };
}

function MermaidBlock({ code }: { code: string }) {
  const dark = useDarkTheme();
  const [rendered, setRendered] = useState<{ code: string; dark: boolean; svg: string } | null>(null);
  const [failed, setFailed] = useState<{ code: string; dark: boolean } | null>(null);
  const [fullscreen, setFullscreen] = useState(false);
  const [containerWidth, setContainerWidth] = useState(0);
  const [id] = useState(() => `bridge-mermaid-${++mermaidSequence}`);
  const holder = useRef<HTMLDivElement>(null);

  useEffect(() => {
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
      try {
        const mermaid = (await import("mermaid")).default;
        mermaid.initialize({ startOnLoad: false, theme: dark ? "dark" : "default", securityLevel: "strict" });
        await mermaid.parse(code);
        const result = await mermaid.render(id, code);
        if (!cancelled) setRendered({ code, dark, svg: result.svg });
      } catch {
        if (!cancelled) setFailed({ code, dark });
      }
    })();
    return () => { cancelled = true; };
  }, [code, dark, id]);

  if (failed?.code === code && failed.dark === dark) {
    return <div className="my-[0.8em]">
      <div className="mb-[0.35em] text-xs text-warning">Could not render this Mermaid diagram — showing its source.</div>
      <CodeBlock lang="mermaid" body={code} />
    </div>;
  }
  if (rendered?.code !== code || rendered.dark !== dark) {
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
      <div role="img" aria-label="Mermaid diagram" dangerouslySetInnerHTML={{ __html: rendered.svg }} />
    </VisualFullscreen>
  </div>;
}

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

function Alert({ kind, children }: { kind: AlertKind; children: React.ReactNode }) {
  const { label, icon: Icon, tone } = ALERTS[kind];
  return <div role="note" aria-label={label} data-alert={kind} className="my-[0.8em] rounded-lg border border-border bg-muted/40 px-3 py-2">
    <div className={`mb-1 flex items-center gap-1.5 font-medium ${tone}`}><Icon size={13} aria-hidden="true" className="shrink-0" />{label}</div>
    <div data-alert-body="">{children}</div>
  </div>;
}

function renderBlocks(blocks: Block[]): React.ReactNode[] {
  return blocks.map((block, index) => {
    if (block.kind === "code") return <CodeBlock key={index} lang={block.lang} body={block.body} closed={block.closed} />;
    if (block.kind === "diagram") return <DiagramBlock key={index} spec={block.spec} />;
    if (block.kind === "mermaid") return <MermaidBlock key={index} code={block.code} />;
    if (block.kind === "storage-plan") return <StoragePlanCard key={index} body={block.body} />;
    if (block.kind === "math") return <MathBlock key={index} tex={block.tex} />;
    if (block.kind === "html") return <HtmlBlock key={index} html={block.html} />;
    if (block.kind === "heading") {
      const H = (`h${Math.min(block.level, 4)}`) as keyof JSX.IntrinsicElements;
      return <H key={index}>{renderInline(block.text)}</H>;
    }
    if (block.kind === "rule") return <hr key={index} />;
    if (block.kind === "quote") {
      return block.alert
        ? <Alert key={index} kind={block.alert}>{renderBlocks(block.blocks)}</Alert>
        : <blockquote key={index}>{renderBlocks(block.blocks)}</blockquote>;
    }
    if (block.kind === "table") {
      return (
        <table key={index}>
          <thead><tr>{block.header.map((cell, cellIndex) => <th key={cellIndex}>{renderInline(cell)}</th>)}</tr></thead>
          <tbody>
            {block.rows.map((row, rowIndex) => (
              <tr key={rowIndex}>{row.map((cell, cellIndex) => <td key={cellIndex}>{renderInline(cell)}</td>)}</tr>
            ))}
          </tbody>
        </table>
      );
    }
    if (block.kind === "list") {
      const items = block.items.map((item, itemIndex) => {
        const task = TASK_ITEM.exec(item.text);
        if (!task) return <li key={itemIndex}>{renderInline(item.text)}{renderBlocks(item.children)}</li>;
        return (
          <li key={itemIndex} className="list-none">
            <Checkbox checked={task[1] !== " "} readOnly aria-label={task[1] === " " ? "Not done" : "Done"} className="-ml-[1.4em] mr-[0.4em] align-[-0.15em]" />
            {renderInline(task[2])}{renderBlocks(item.children)}
          </li>
        );
      });
      return block.ordered
        ? <ol key={index} start={block.start === 1 ? undefined : block.start}>{items}</ol>
        : <ul key={index}>{items}</ul>;
    }
    return <p key={index}>{renderInline(block.text)}</p>;
  });
}

const TASK_ITEM = /^\[([ xX])\]\s+([\s\S]*)$/;

export const Markdown = memo(function Markdown({ text, richFences = true }: { text: string; richFences?: boolean }) {
  return <div className="md select-text">{renderBlocks(splitBlocks(text, { richFences }))}</div>;
});
