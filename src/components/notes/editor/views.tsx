// How images, child pages, embedded databases and wiki links draw inside the editor.

import { createContext, lazy, Suspense, useContext, useEffect, useRef, useState, type FocusEvent, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { RowButton } from "@/components/ui/row";
import { Skeleton, SkeletonRegion } from "@/components/ui/skeleton";
import { Tip } from "@/components/ui/tooltip";
import Image from "@tiptap/extension-image";
import { FencedCodeBlock } from "./extensions";
import { NodeViewContent, NodeViewWrapper, ReactNodeViewRenderer, type ReactNodeViewProps } from "@tiptap/react";
import { ArrowUpRight, FileText, Info, Lightbulb, MessageSquareWarning, OctagonAlert, Table2, TriangleAlert } from "lucide-react";
// clsx rather than cn: tailwind-merge does not know the text-ui and
// text-caption sizes, and drops them beside a text color.
import { clsx } from "clsx";
import { assetUrl } from "./assets";
import { RichFence, richFenceKind } from "../../Markdown";
import { useDarkTheme } from "../../../appearance";
import { InteractiveBlock, type SharedConsent } from "../../interactive/InteractiveBlock";
import { bridgeStorage } from "../../interactive/bridgeStorage";
import { editorBlockId, editorHtmlBlockNumber } from "../../interactive/editorBlocks";
import { PageAppBlock } from "../../interactive/PageAppBlock";
import { appFenceBody, blockKindOf, THEME_FENCE } from "../../../artifactBundle";
import { DrawingBlock, isDrawingFence, readsAsDrawing } from "./drawing";
import { Callout, CALLOUT_KINDS, DatabaseEmbed, PageLink, WikiLink, type CalloutKind } from "./blocks";
import { useResetOnChange } from "../../../useResetOnChange";

const SharedTheme = lazy(() => import("../../themes/SharedTheme").then(module => ({ default: module.SharedThemeBlock })));

/** What the views need from the page around the editor. */
export interface EditorPages {
  title: (id: string) => string | undefined;
  open: (id: string) => void;
  /** Open the page titled so, creating it first when none has that title. */
  openByTitle?: (title: string) => void;
  /** The pages a [[ menu can suggest, newest first. */
  pages?: () => { id: string; title: string }[];
  /** A database's live table, for a `<database>` block. */
  renderDatabase?: (id: string, view: string | null) => ReactNode;
  /** Set once Bridge may run HTML blocks (A9): the page their state is kept
   *  on, and who to ask before a `shared` write. Unset, they stay static. */
  interactiveBlocks?: {
    pageId: string;
    consent: (blockId: string) => SharedConsent | null;
    /** The page is a copy of one from outside the reader's organization: its
     *  blocks open paused (A15). Null while that is being worked out. */
    outside?: boolean | null;
    /** Sends a block's error to the chat that wrote the page, by the block's
     *  number; null when there is no such chat. */
    fix?: { send: (block: number, problem: string) => Promise<string> } | null;
  };
}
export const EditorPagesContext = createContext<EditorPages>({ title: () => undefined, open: () => undefined });

const IMAGE_MIN_PX = 120;

/** The width the image's title holds ("420"), 0 or missing meaning natural. */
export function imageWidthOf(title: unknown): number | null {
  const parsed = title == null ? null : /^\d{1,4}$/.exec(String(title).trim());
  return parsed && Number(parsed[0]) > 0 ? Math.max(IMAGE_MIN_PX, Number(parsed[0])) : null;
}

/** The width a drag with a left or right handle lands on, clamped between
 *  120px and the column the editor sits in. */
export function draggedImageWidth(edge: "left" | "right", startX: number, width: number, x: number, available: number): number {
  const wanted = edge === "left" ? width + (startX - x) : width + (x - startX);
  return Math.round(Math.min(Math.max(wanted, IMAGE_MIN_PX), Math.max(IMAGE_MIN_PX, available)));
}

function ImageView({ node, updateAttributes, selected }: ReactNodeViewProps) {
  const src = String(node.attrs.src ?? "");
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [live, setLive] = useState<number | null>(null);
  const figure = useRef<HTMLElement>(null);
  const captionBox = useRef<HTMLElement>(null);
  // A drag in progress, dropped without saving if the view goes first.
  const dragging = useRef<(() => void) | null>(null);
  useEffect(() => () => dragging.current?.(), []);
  useResetOnChange([src], () => setFailed(false));
  useEffect(() => {
    let current = true;
    assetUrl(src).then(next => { if (current) setUrl(next); }, () => { if (current) setFailed(true); });
    return () => { current = false; };
  }, [src]);
  // The title holds the width; a title that is words stays the image's own,
  // and that image keeps its natural size rather than lose it to a drag.
  const title = node.attrs.title == null ? "" : String(node.attrs.title);
  const resizable = !title.trim() || /^\d{1,4}$/.test(title.trim());
  const width = live ?? (resizable ? imageWidthOf(title) : null);
  const caption = String(node.attrs.alt ?? "");
  // The browser edits the caption's text, so React never renders into it:
  // the box takes the alt text only when it changes from outside.
  useEffect(() => {
    const box = captionBox.current;
    if (box && box.textContent !== caption) box.textContent = caption;
  }, [caption]);
  const commitCaption = (event: FocusEvent<HTMLElement>) => {
    // `![…]` holds the caption unescaped, so a bracket would end the image.
    const text = (event.currentTarget.textContent ?? "").replace(/\n/g, " ").replace(/[[\]]/g, "");
    if (event.currentTarget.textContent !== text) event.currentTarget.textContent = text;
    if (text !== caption) updateAttributes({ alt: text });
  };
  const beginDrag = (edge: "left" | "right") => (event: React.PointerEvent) => {
    event.preventDefault();
    event.stopPropagation();
    const image = figure.current?.querySelector("img");
    if (!image) return;
    const imageRect = image.getBoundingClientRect();
    const start = {
      edge,
      x: event.clientX,
      width: imageRect.width,
      available: figure.current?.closest("article")?.clientWidth ?? imageRect.width,
    };
    let settled: number | null = null;
    const move = (dragEvent: PointerEvent) => {
      settled = draggedImageWidth(start.edge, start.x, start.width, dragEvent.clientX, start.available);
      setLive(settled);
    };
    const stop = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", cancel);
      dragging.current = null;
    };
    const finish = () => {
      stop();
      setLive(null);
      if (settled != null) updateAttributes({ title: String(settled) });
    };
    const cancel = () => { stop(); setLive(null); };
    dragging.current?.();
    dragging.current = stop;
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", cancel);
  };
  const handle = clsx("absolute top-1/2 z-10 h-12 w-1.5 -translate-y-1/2 cursor-col-resize rounded-full bg-foreground/40 opacity-0 transition-opacity", selected ? "opacity-100" : "group-hover:opacity-100");
  return <NodeViewWrapper as="figure" ref={figure} data-drag-handle="" data-note-image="" className="group relative mx-auto w-fit max-w-full font-sans">
    <span className="relative block w-fit max-w-full">
      {failed
        ? <div className="rounded-lg bg-muted px-3 py-6 text-center text-meta text-muted-foreground">Couldn't load {src}</div>
        : url
          ? <img
            src={url}
            alt={caption}
            // oxlint-disable-next-line bridge/no-native-title-tooltip -- the image's Markdown title, kept on the element as content
            title={resizable ? undefined : title}
            draggable={false}
            // The width is the one computed thing a utility cannot say.
            style={width == null ? undefined : { width: `${width}px` }}
            className={clsx("mx-auto block max-h-[36rem] max-w-full rounded-lg", selected && "ring-2 ring-ring ring-offset-2 ring-offset-background")}
          />
          : <SkeletonRegion label="Loading image"><Skeleton className="h-40 rounded-lg" /></SkeletonRegion>}
      {url && !failed && resizable && <>
        {/* oxlint-disable-next-line bridge/no-raw-controls -- a resize handle, dragged rather than pressed */}
        <button type="button" contentEditable={false} aria-label="Resize from the left edge" onPointerDown={beginDrag("left")} className={clsx(handle, "left-0 -translate-x-1/2")} />
        {/* oxlint-disable-next-line bridge/no-raw-controls -- a resize handle, dragged rather than pressed */}
        <button type="button" contentEditable={false} aria-label="Resize from the right edge" onPointerDown={beginDrag("right")} className={clsx(handle, "right-0 translate-x-1/2")} />
      </>}
    </span>
    <figcaption
      ref={captionBox}
      contentEditable
      suppressContentEditableWarning
      spellCheck="false"
      aria-label="Caption"
      onKeyDown={event => {
        if (event.key === "Enter") { event.preventDefault(); event.currentTarget.blur(); }
        // Select all means the caption, not the page around it.
        if (event.key === "a" && (event.metaKey || event.ctrlKey)) {
          event.preventDefault();
          getSelection()?.selectAllChildren(event.currentTarget);
        }
      }}
      onBlur={commitCaption}
      data-empty={caption ? undefined : ""}
      // An empty caption shows while the image is selected or in use, with a
      // prompt to type one.
      className={clsx("mt-1.5 text-center text-meta leading-relaxed text-muted-foreground outline-none empty:before:text-faint empty:before:content-['Add_a_caption']", !selected && "data-[empty]:hidden group-focus-within:data-[empty]:block")}
    />
  </NodeViewWrapper>;
}

export const NoteImage = Image.extend({
  // The wrapper hugs the picture, so its handles and outline do too.
  addNodeView() { return ReactNodeViewRenderer(ImageView, { className: "mx-auto w-fit max-w-full" }); },
});

function PageLinkView({ node, selected }: ReactNodeViewProps) {
  const pages = useContext(EditorPagesContext);
  const id = String(node.attrs.id ?? "");
  const title = pages.title(id) ?? (String(node.attrs.title ?? "") || "Untitled");
  return <NodeViewWrapper data-drag-handle="" className="font-sans">
    <RowButton
      size="sm"
      tone="selection"
      active={selected}
      contentEditable={false}
      onClick={() => pages.open(id)}
      className="-mx-1.5 w-[calc(100%+0.75rem)]"
    >
      <FileText size={16} strokeWidth={1.75} aria-hidden="true" className="shrink-0 text-muted-foreground" />
      <span className="min-w-0 truncate text-message underline decoration-border underline-offset-4">{title || "Untitled"}</span>
    </RowButton>
  </NodeViewWrapper>;
}

export const NotePageLink = PageLink.extend({
  addNodeView() { return ReactNodeViewRenderer(PageLinkView); },
});

function DatabaseEmbedView({ node, selected }: ReactNodeViewProps) {
  const pages = useContext(EditorPagesContext);
  const id = String(node.attrs.id ?? "");
  const view = node.attrs.view == null ? null : String(node.attrs.view);
  const title = pages.title(id) ?? String(node.attrs.title ?? "");
  return <NodeViewWrapper data-drag-handle="" className={clsx("rounded-lg font-sans text-base", selected && "ring-2 ring-ring ring-offset-2 ring-offset-background")}>
    <div contentEditable={false} className="mb-1.5 flex items-center gap-2">
      <Table2 size={15} strokeWidth={1.75} aria-hidden="true" className="shrink-0 text-muted-foreground" />
      <span className="min-w-0 flex-1 truncate text-message font-semibold text-foreground">{title || "Untitled database"}</span>
      <Button variant="ghost" className="shrink-0" onClick={() => pages.open(id)}>
        <ArrowUpRight aria-hidden="true" />Open as page
      </Button>
    </div>
    <div contentEditable={false} data-database-frame="" className="max-h-[480px]">
      {pages.renderDatabase?.(id, view) ?? <p className="m-0 rounded-lg bg-muted px-3 py-4 text-ui text-muted-foreground">{title || "Untitled database"}</p>}
    </div>
  </NodeViewWrapper>;
}

export const NoteDatabaseEmbed = DatabaseEmbed.extend({
  // The table takes its own clicks and keys; only the title bar selects the block.
  addNodeView() {
    return ReactNodeViewRenderer(DatabaseEmbedView, {
      stopEvent: ({ event }) => !!(event.target as HTMLElement | null)?.closest?.("[data-database-frame]"),
    });
  },
});

function WikiLinkView({ node }: ReactNodeViewProps) {
  const pages = useContext(EditorPagesContext);
  // Spacing is kept in the Markdown, not in what the pill says or opens.
  const target = String(node.attrs.target ?? "").trim();
  const alias = node.attrs.alias == null ? null : String(node.attrs.alias).trim() || null;
  return <NodeViewWrapper as="span" className="inline">
    <Tip label={`Open the page ${target}`}><Button variant="link" size="inline"
      contentEditable={false}
      aria-label={`Open the page ${target}`}
      onClick={() => { if (target) pages.openByTitle?.(target); }}
    >
      <FileText size={13} strokeWidth={1.75} aria-hidden="true" className="relative top-[1px] shrink-0 text-muted-foreground" />
      {/* On the sentence's baseline, not the icon's. */}
      <span className="min-w-0 self-baseline truncate">{alias ?? target}</span>
    </Button></Tip>
  </NodeViewWrapper>;
}

export const NoteWikiLink = WikiLink.extend({
  addNodeView() { return ReactNodeViewRenderer(WikiLinkView); },
});

const CALLOUT_LOOK: Record<CalloutKind, { label: string; icon: typeof Info; tone: string }> = {
  NOTE: { label: "Note", icon: Info, tone: "bg-muted" },
  TIP: { label: "Tip", icon: Lightbulb, tone: "bg-muted" },
  IMPORTANT: { label: "Important", icon: MessageSquareWarning, tone: "bg-muted" },
  WARNING: { label: "Warning", icon: TriangleAlert, tone: "bg-warning/10" },
  CAUTION: { label: "Caution", icon: OctagonAlert, tone: "bg-destructive/10" },
};

function CalloutView({ node, updateAttributes }: ReactNodeViewProps) {
  const kind = (CALLOUT_KINDS.includes(node.attrs.kind) ? node.attrs.kind : "NOTE") as CalloutKind;
  const look = CALLOUT_LOOK[kind];
  const next = CALLOUT_KINDS[(CALLOUT_KINDS.indexOf(kind) + 1) % CALLOUT_KINDS.length];
  return <NodeViewWrapper as="aside" data-callout="" data-kind={kind} className={clsx("flex gap-2.5 rounded-lg px-4 py-3.5", look.tone)}>
    <Button
      variant="ghost"
      size="icon-compact"
      contentEditable={false}
      aria-label={`${look.label} callout. Change to ${CALLOUT_LOOK[next].label}`}
      tooltip={`${look.label} · click to change`}
      onClick={() => updateAttributes({ kind: next })}
      className="mt-1"
    >
      <look.icon size={15} strokeWidth={1.9} aria-hidden="true" className={kind === "WARNING" ? "size-3.5 text-warning" : kind === "CAUTION" ? "size-3.5 text-destructive" : "size-3.5"} />
    </Button>
    <NodeViewContent className="note-callout-body min-w-0 flex-1" />
  </NodeViewWrapper>;
}

export const NoteCallout = Callout.extend({
  addNodeView() { return ReactNodeViewRenderer(CalloutView); },
});

/** Whether the editor is focused with the cursor inside the node at `getPos`. */
function useCursorInside(editor: ReactNodeViewProps["editor"], getPos: ReactNodeViewProps["getPos"], size: number): boolean {
  const read = () => {
    const at = getPos();
    if (typeof at !== "number" || !editor.isFocused) return false;
    const { from, to } = editor.state.selection;
    return from > at && to < at + size;
  };
  const [inside, setInside] = useState(read);
  useEffect(() => {
    const update = () => setInside(read());
    update();
    editor.on("selectionUpdate", update);
    editor.on("focus", update);
    editor.on("blur", update);
    return () => { editor.off("selectionUpdate", update); editor.off("focus", update); editor.off("blur", update); };
  }, [editor, getPos, size]); // eslint-disable-line react-hooks/exhaustive-deps
  return inside;
}

/** Whether the node at `pos` is the page's only block, ignoring empty paragraphs. */
export function isOnlyBlock(doc: ReactNodeViewProps["editor"]["state"]["doc"], pos: number | undefined): boolean {
  if (typeof pos !== "number") return false;
  let only = true;
  doc.forEach((child, offset) => {
    if (offset === pos) return;
    if (child.type.name === "paragraph" && child.content.size === 0) return;
    only = false;
  });
  return only && doc.nodeAt(pos) !== null;
}

/** Page mode (A15): the page's body is this one block, so it fills the reading area. */
function useOnlyBlock(editor: ReactNodeViewProps["editor"], getPos: ReactNodeViewProps["getPos"]): boolean {
  const read = () => isOnlyBlock(editor.state.doc, getPos());
  const [only, setOnly] = useState(read);
  useEffect(() => {
    const update = () => setOnly(read());
    update();
    editor.on("update", update);
    return () => { editor.off("update", update); };
  }, [editor, getPos]); // eslint-disable-line react-hooks/exhaustive-deps
  return only;
}

// A fence chat draws as a figure (Mermaid, diagram, math, HTML) draws the same
// way here, through the chat's own renderer. The source stays in the document,
// hidden, and comes back while the cursor is in it.
/** An HTML block that runs, keeping its state on the page's room. */
function InteractiveFence({ html, blockId, blockNumber, blocks, page }: { html: string; blockId: string; blockNumber: () => number | null; blocks: NonNullable<EditorPages["interactiveBlocks"]>; page: boolean }) {
  const dark = useDarkTheme();
  if (blocks.outside === null) return <div data-block-waiting="" className="my-3 h-24 rounded-md bg-muted/40" />;
  const chat = blocks.fix;
  // Counted when Fix is pressed: a block added above since has moved this one.
  const fix = chat && { send: async (problem: string) => {
    const number = blockNumber();
    if (number === null) throw new Error("This block is no longer on the page.");
    return chat.send(number, problem);
  } };
  const block = <InteractiveBlock html={html} blockId={blockId} frame="local" storage={bridgeStorage(blocks.pageId, blockId)} consent={blocks.consent(blockId)} theme={dark ? "dark" : "light"} fill={page} outside={blocks.outside === true} fix={fix} />;
  // A page that is only this block is a plain artifact: the block takes the
  // reading area's height, so its own `100vh` means the reading area.
  return page ? <div data-page-mode="" className="h-[calc(100dvh-12rem)] min-h-80">{block}</div> : block;
}

function AppFence({ app, blockId, blocks, onSnapshot }: { app: { appId: string; snapshot: boolean }; blockId: string; blocks: NonNullable<EditorPages["interactiveBlocks"]>; onSnapshot: (snapshot: boolean) => void }) {
  const dark = useDarkTheme();
  return <PageAppBlock pageId={blocks.pageId} blockId={blockId} appId={app.appId} snapshot={app.snapshot} consent={blocks.consent(blockId)} theme={dark ? "dark" : "light"} onSnapshot={onSnapshot} />;
}

function CodeBlockView({ node, editor, getPos }: ReactNodeViewProps) {
  const lang = String(node.attrs.language ?? "");
  const body = node.textContent;
  const blocks = useContext(EditorPagesContext).interactiveBlocks;
  const inside = useCursorInside(editor, getPos, node.nodeSize);
  const only = useOnlyBlock(editor, getPos);
  const drawing = isDrawingFence(lang) && readsAsDrawing(body) && !inside;
  const app = blocks && blockKindOf(lang) === "app" ? appFenceBody(body) : null;
  const theme = lang.trim().toLowerCase() === THEME_FENCE && !inside;
  const figure = drawing || theme || ((!!richFenceKind(lang) || app !== null) && body.trim() !== "" && !inside);
  const edit = (event: React.MouseEvent) => {
    // The figure's own buttons (copy, expand) keep their clicks.
    if ((event.target as Element).closest("button, a, iframe")) return;
    const at = getPos();
    if (typeof at !== "number") return;
    event.preventDefault();
    editor.chain().focus().setTextSelection(at + node.nodeSize - 1).run();
  };
  // A drawing saves the whole scene back into the block's text.
  const save = (text: string) => {
    const at = getPos();
    const current = typeof at === "number" ? editor.state.doc.nodeAt(at) : null;
    if (typeof at !== "number" || !current || current.type.name !== node.type.name || current.textContent === text) return;
    editor.chain().command(({ tr }) => {
      tr.replaceWith(at + 1, at + current.nodeSize - 1, editor.schema.text(text));
      return true;
    }).run();
  };
  return <NodeViewWrapper data-language={lang || undefined}>
    {drawing && <DrawingBlock body={body} onSave={save} />}
    {theme && <div contentEditable={false} data-theme-block="" className="font-sans">
      <Suspense fallback={<SkeletonRegion label="Opening the theme"><Skeleton className="h-56 w-full" /></SkeletonRegion>}><SharedTheme body={body} /></Suspense>
    </div>}
    {figure && !drawing && !theme && <div contentEditable={false} data-rich-fence="" onMouseDown={edit} className="cursor-text font-sans">
      {blocks && app ? <AppFence app={app} blockId={blockIdAt(editor.state.doc, getPos(), "app")} blocks={blocks} onSnapshot={snapshot => save(JSON.stringify(snapshot ? { app: app.appId, snapshot: true } : { app: app.appId }))} />
        : blocks && richFenceKind(lang) === "html" ? <InteractiveFence html={body} blockId={blockIdAt(editor.state.doc, getPos(), "html")} blockNumber={() => blockNumberAt(editor.state.doc, getPos())} blocks={blocks} page={only} /> : <RichFence lang={lang} body={body} />}
    </div>}
    <pre hidden={figure}><NodeViewContent<"code"> as="code" className={lang ? `language-${lang}` : undefined} /></pre>
  </NodeViewWrapper>;
}

function blockIdAt(doc: Parameters<typeof editorBlockId>[0], at: number | undefined, kind: "html" | "app"): string {
  return (typeof at === "number" ? editorBlockId(doc, at) : null) ?? `${kind}-1`;
}

function blockNumberAt(doc: Parameters<typeof editorBlockId>[0], at: number | undefined): number | null {
  return typeof at === "number" ? editorHtmlBlockNumber(doc, at) : null;
}

export const NoteCodeBlock = FencedCodeBlock.extend({
  addNodeView() { return ReactNodeViewRenderer(CodeBlockView); },
});
