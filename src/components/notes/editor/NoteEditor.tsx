// Your words as a Notion-style page: blocks, a `/` menu, a selection
// toolbar, block handles, images and math, with no Markdown on screen.
//
// The page stays Markdown underneath. The editor hands its Markdown to the
// draft (at most every 250 ms while typing, and at once on `commit`), with
// every block the person did not touch kept byte for byte (`keepUntouched`).
// A change from outside (an agent, the `.md` file, a restore, someone else
// typing on a live page) replaces the content, or merges three ways with
// typing not yet handed over; the caret stays on the same words.
//
// On a live page (A7) the editor hands over every 120 ms, says where the
// caret is at most every 100 ms, and draws other people's carets.

import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from "react";
import { EditorContent, useEditor } from "@tiptap/react";
import type { Editor } from "@tiptap/core";
import { keepUntouched, splitTitleHeading, type BlockCodec } from "../../../notesBlocks";
import { rebaseDraft } from "../../../notesDraft";
import { friendlyError } from "../../../errors";
import { assetRefusal, uploadAsset, ASSET_TYPES } from "./assets";
import { editorCodec } from "./codec";
import { noteExtensions } from "./extensions";
import { MathPopover, type MathEdit } from "./math";
import { installMinimalEscaping } from "./markdownText";
import { SlashMenu, slashCommand, type BlockHost, type SlashMenuHandle, type SlashState } from "./slash";
import { AppPicker, appBlockFence, newAppBlockId } from "./AppPicker";
import { SelectionToolbar } from "./toolbar";
import { WikiMenu, wikiCommand, type WikiMenuHandle, type WikiState } from "./wiki";
import { BlockHandle } from "./handle";
import { RemoteCarets, remoteCaretsKey, type RemoteCaret } from "./remoteCarets";
import { CommentHighlights, commentHighlightsKey, type CommentRange } from "./commentHighlights";
import { offsetOfPos, mapOffset, posOfOffset } from "./yMarkdownBridge";
import type { CommentAnchor, NotePeer, PageCursor } from "../../../protocol/generated/protocol";
import { EditorPagesContext, NoteCallout, NoteCodeBlock, NoteDatabaseEmbed, NoteImage, NotePageLink, NoteWikiLink, type EditorPages } from "./views";

export const HAND_OVER_MS = 250;
/** On a live page, typing reaches the other editors sooner. */
export const HAND_OVER_LIVE_MS = 120;
/** At most one caret report per this long. */
export const CURSOR_MS = 100;

export interface NoteEditorHandle {
  /** Hand everything typed so far to `onChange` now. */
  commit: () => void;
  focus: (at?: "start" | "end") => void;
}

export interface NoteEditorProps {
  /** The page body as the draft holds it. */
  text: string;
  title: string | null;
  onChange: (text: string) => void;
  /** The editor lost focus, after handing over what was typed. */
  onLeave?: () => void;
  pages: EditorPages;
  /** Make a page titled so (null: untitled, the `/` menu's Page); resolves to
   *  it, or null if it failed. */
  onCreatePage: (title: string | null) => Promise<{ id: string; title: string } | null>;
  /** Make a database under this page (the `/` menu's Database); resolves to it, or null. */
  onCreateDatabase?: () => Promise<{ id: string; title: string } | null>;
  onError: (message: string) => void;
  /** Someone else may be editing: hand over sooner and report the caret. */
  live?: boolean;
  /** Who else is on the page, with carets as offsets into `text`. */
  peers?: NotePeer[];
  /** Where the caret is, as offsets into the page's Markdown. */
  onCursor?: (cursor: PageCursor) => void;
  /** Passages with comment threads, as offsets into `text`. */
  highlights?: { threadId: string; startUtf16: number; endUtf16: number }[];
  activeThread?: string | null;
  onOpenThread?: (threadId: string) => void;
  /** The selection toolbar's Comment, with the passage as a quote. */
  onComment?: (anchor: CommentAnchor) => void;
}

/** A quote's most characters, and of its context each side (Cloud's limits). */
const QUOTE_MAX = 500;
const CONTEXT = 32;
/** Never cut between the two halves of an emoji. */
const lowSurrogate = (text: string, at: number) => { const code = text.charCodeAt(at); return code >= 0xdc00 && code <= 0xdfff; };

const imageFiles = (data: DataTransfer | null) => Array.from(data?.files ?? []).filter(file => file.type.startsWith("image/"));
const altText = (name: string) => name.replace(/\.[a-z0-9]+$/i, "").replace(/[[\]]/g, "");

export const NoteEditor = forwardRef<NoteEditorHandle, NoteEditorProps>(function NoteEditor(props, ref) {
  const latest = useRef(props);
  latest.current = props;
  // The title heading (if the body opens with one) stays out of the editor.
  const split = useRef(splitTitleHeading(props.text, props.title));
  /** The body the document was last in step with. */
  const source = useRef(split.current.body);
  /** The full text last handed out or taken in. */
  const emitted = useRef(props.text);
  const dirty = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout>>();
  const codec = useRef<BlockCodec | null>(null);
  /** The editor's create event has run, so `codec` is set. Effects that need
   *  the codec and found it missing run again on this. */
  const [codecReady, setCodecReady] = useState(false);
  const area = useRef<HTMLDivElement>(null);
  const files = useRef<HTMLInputElement>(null);
  const imageAt = useRef<number | null>(null);
  const slashMenu = useRef<SlashMenuHandle>(null);
  const [slash, setSlash] = useState<SlashState | null>(null);
  const wikiMenu = useRef<WikiMenuHandle>(null);
  const [wiki, setWiki] = useState<WikiState | null>(null);
  const [math, setMath] = useState<MathEdit | null>(null);
  const [uploading, setUploading] = useState<string | null>(null);
  // Where the App choice puts its block, while its picker is open.
  const [appAt, setAppAt] = useState<number | null>(null);
  const editorRef = useRef<Editor | null>(null);
  const cursorTimer = useRef<ReturnType<typeof setTimeout>>();

  // Tiptap writes each empty paragraph after the first as a `&nbsp;` line;
  // the file keeps blank lines plain.
  const markdown = useCallback((editor: Editor) => keepUntouched(source.current, editor.getMarkdown().replace(/(^|\n)&nbsp;(?=\n|$)/g, "$1"), codec.current!), []);

  /** The body the editor shows now, as it would hand it over. */
  const shown = useCallback((editor: Editor) => (dirty.current ? markdown(editor) : source.current), [markdown]);

  /** Where the caret is in the page's Markdown. */
  const caretOffsets = useCallback((editor: Editor) => {
    const body = shown(editor);
    const { anchor, head, $head } = editor.state.selection;
    const lead = split.current.head.length;
    return { anchorUtf16: lead + offsetOfPos(editor, anchor, body).at, headUtf16: lead + offsetOfPos(editor, head, body).at, blockHint: String($head.index(0)) };
  }, [shown]);

  const reportCursor = useCallback(() => {
    if (!latest.current.live || !latest.current.onCursor || cursorTimer.current) return;
    cursorTimer.current = setTimeout(() => {
      cursorTimer.current = undefined;
      const editor = editorRef.current;
      if (editor && codec.current && editor.isFocused) latest.current.onCursor?.(caretOffsets(editor));
    }, CURSOR_MS);
  }, [caretOffsets]);

  const commit = useCallback(() => {
    clearTimeout(timer.current);
    const editor = editorRef.current;
    if (!dirty.current || !editor || !codec.current) return;
    dirty.current = false;
    source.current = markdown(editor);
    const full = split.current.head + source.current;
    if (full === emitted.current) return;
    emitted.current = full;
    latest.current.onChange(full);
  }, [markdown]);

  const openMath = useCallback((kind: "inline" | "block", pos: number, latex: string, existing: boolean, replace?: { from: number; to: number }) => {
    const editor = editorRef.current;
    if (!editor) return;
    const dom = existing ? editor.view.nodeDOM(pos) : null;
    let rect: DOMRect | null = dom instanceof HTMLElement ? dom.getBoundingClientRect() : null;
    if (!rect) {
      try {
        const coords = editor.view.coordsAtPos(Math.min(pos, editor.state.doc.content.size));
        rect = new DOMRect(coords.left, coords.top, 0, coords.bottom - coords.top);
      } catch { /* no layout (tests): the popover takes a default place */ }
    }
    setMath({ kind, pos, latex, existing, rect, replace });
  }, []);

  const insertImages = useCallback(async (list: File[], at: number) => {
    const editor = editorRef.current;
    if (!editor) return;
    let pos = at;
    for (const file of list) {
      const refusal = assetRefusal(file);
      if (refusal) { latest.current.onError(refusal); continue; }
      setUploading(file.name || "image");
      try {
        const path = await uploadAsset(file);
        const node = { type: "image", attrs: { src: path, alt: altText(file.name) } };
        editor.chain().focus().insertContentAt(Math.min(pos, editor.state.doc.content.size), node).run();
        pos = editor.state.selection.to;
      } catch (error) {
        latest.current.onError(`Couldn't add ${file.name || "the image"}. ${friendlyError(error, "")}`.trim());
      } finally {
        setUploading(null);
      }
    }
  }, []);

  const host = useRef<BlockHost>({
    pickApp: at => setAppAt(at),
    pickImage: at => { imageAt.current = at; files.current?.click(); },
    editMath: (kind, at) => openMath(kind, at, "", false),
    createPage: at => {
      void latest.current.onCreatePage(null).then(page => {
        const editor = editorRef.current;
        if (!page || !editor) return;
        editor.chain().focus().insertContentAt(Math.min(at, editor.state.doc.content.size), { type: "pageLink", attrs: page }).run();
      });
    },
    createDatabase: at => {
      void latest.current.onCreateDatabase?.().then(database => {
        const editor = editorRef.current;
        if (!database || !editor) return;
        editor.chain().focus().insertContentAt(Math.min(at, editor.state.doc.content.size), { type: "databaseEmbed", attrs: { id: database.id, view: null, title: database.title } }).run();
      });
    },
  });
  const wikiHost = () => ({
    pages: () => latest.current.pages.pages?.() ?? [],
    createByTitle: async (title: string) => {
      const page = await latest.current.onCreatePage(title);
      return page ? { id: page.id, title: page.title } : null;
    },
  });

  // Both menus share the keydown path; each answers only while its own menu
  // is open.
  const menuKeys = useCallback((event: KeyboardEvent) => {
    if (wikiMenu.current?.onKeyDown(event)) return true;
    return slashMenu.current?.onKeyDown(event) ?? false;
  }, []);

  const editor = useEditor({
    content: split.current.body,
    contentType: "markdown",
    extensions: noteExtensions({
      image: NoteImage,
      pageLink: NotePageLink,
      databaseEmbed: NoteDatabaseEmbed,
      wikiLink: NoteWikiLink,
      callout: NoteCallout,
      codeBlock: NoteCodeBlock,
      onMathClick: (kind, latex, pos) => openMath(kind, pos, latex, true),
      extra: [
        slashCommand(setSlash, menuKeys, () => host.current),
        wikiCommand(setWiki, menuKeys, wikiHost),
        RemoteCarets,
        CommentHighlights.configure({ onOpen: threadId => latest.current.onOpenThread?.(threadId) }),
      ],
    }),
    editorProps: {
      attributes: { class: "note-editor", "aria-label": "Your words", role: "textbox", "aria-multiline": "true", spellcheck: "true" },
      handlePaste: (view, event) => {
        const list = imageFiles(event.clipboardData);
        if (!list.length) return false;
        void insertImages(list, view.state.selection.from);
        return true;
      },
      handleDrop: (view, event, _slice, moved) => {
        const list = moved ? [] : imageFiles(event.dataTransfer);
        if (!list.length) return false;
        void insertImages(list, view.posAtCoords({ left: event.clientX, top: event.clientY })?.pos ?? view.state.selection.from);
        return true;
      },
    },
    onCreate: ({ editor: created }) => {
      editorRef.current = created;
      installMinimalEscaping(created);
      codec.current = editorCodec(created);
      setCodecReady(true);
    },
    onUpdate: () => {
      dirty.current = true;
      clearTimeout(timer.current);
      timer.current = setTimeout(commit, latest.current.live ? HAND_OVER_LIVE_MS : HAND_OVER_MS);
      reportCursor();
    },
    onSelectionUpdate: () => reportCursor(),
    onFocus: () => reportCursor(),
    onBlur: () => { commit(); latest.current.onLeave?.(); },
    onDestroy: () => commit(),
  }, []);

  // A change from outside the editor, or a title change that alters whether a
  // leading `# Title` heading is hidden.
  useEffect(() => {
    if (!editor || !codec.current) return;
    if (props.text === emitted.current) {
      const current = split.current.head + (dirty.current ? markdown(editor) : source.current);
      const nextSplit = splitTitleHeading(current, props.title);
      if (nextSplit.head === split.current.head) return;
      split.current = nextSplit;
      source.current = nextSplit.body;
      const { from, to } = editor.state.selection;
      editor.commands.setContent(nextSplit.body, { contentType: "markdown", emitUpdate: false });
      const size = editor.state.doc.content.size;
      if (editor.isFocused) editor.commands.setTextSelection({ from: Math.min(from, size), to: Math.min(to, size) });
      return;
    }
    clearTimeout(timer.current);
    let next = props.text;
    const before = split.current.head + shown(editor);
    // The caret as offsets into the text before, to carry through the change.
    const caret = editor.isFocused ? caretOffsets(editor) : null;
    if (dirty.current) {
      next = rebaseDraft(emitted.current, before, props.text).text;
      dirty.current = false;
    }
    split.current = splitTitleHeading(next, props.title);
    source.current = split.current.body;
    editor.commands.setContent(split.current.body, { contentType: "markdown", emitUpdate: false });
    if (caret) {
      const lead = split.current.head.length;
      const back = (offset: number) => posOfOffset(editor, Math.max(0, mapOffset(before, next, offset) - lead), source.current).at;
      editor.commands.setTextSelection({ from: back(caret.anchorUtf16), to: back(caret.headUtf16) });
    }
    emitted.current = next;
    if (next !== props.text) latest.current.onChange(next);
  }, [editor, props.text, props.title, markdown, shown, caretOffsets]);

  // Other people's carets, placed in the text the editor shows now.
  useEffect(() => {
    if (!editor || (dirty.current && !codec.current)) return;
    const body = shown(editor);
    const lead = split.current.head.length;
    const carets: RemoteCaret[] = (props.peers ?? []).flatMap(peer => {
      if (peer.headUtf16 == null) return [];
      const head = posOfOffset(editor, Math.max(0, peer.headUtf16 - lead), body);
      const anchor = peer.anchorUtf16 == null ? head : posOfOffset(editor, Math.max(0, peer.anchorUtf16 - lead), body);
      return [{ personId: peer.personId, name: peer.displayName, color: peer.color, anchor: anchor.at, head: head.at, opaque: head.opaque }];
    });
    editor.view.dispatch(editor.state.tr.setMeta(remoteCaretsKey, carets).setMeta("addToHistory", false));
  }, [editor, codecReady, props.peers, props.text, shown]);

  // Passages with threads, placed in the text the editor shows now.
  useEffect(() => {
    if (!editor || (dirty.current && !codec.current)) return;
    const body = shown(editor);
    const lead = split.current.head.length;
    const ranges: CommentRange[] = (props.highlights ?? []).flatMap(range => {
      const from = posOfOffset(editor, Math.max(0, range.startUtf16 - lead), body);
      const to = posOfOffset(editor, Math.max(0, range.endUtf16 - lead), body);
      return from.opaque || to.opaque || from.at >= to.at ? [] : [{ threadId: range.threadId, from: from.at, to: to.at }];
    });
    editor.view.dispatch(editor.state.tr.setMeta(commentHighlightsKey, { ranges, active: props.activeThread ?? null }).setMeta("addToHistory", false));
  }, [editor, codecReady, props.highlights, props.activeThread, props.text, shown]);

  /** The selection as a quote of the page's Markdown, with its context. */
  const quoteSelection = () => {
    if (!editor || !latest.current.onComment) return;
    commit();
    const body = shown(editor);
    const lead = split.current.head.length;
    const full = split.current.head + body;
    const { from, to } = editor.state.selection;
    let start = lead + offsetOfPos(editor, from, body).at;
    let end = Math.min(lead + offsetOfPos(editor, to, body).at, start + QUOTE_MAX);
    if (lowSurrogate(full, end)) end -= 1;
    if (end <= start || !full.slice(start, end).trim()) return;
    let before = Math.max(0, start - CONTEXT);
    if (lowSurrogate(full, before)) before += 1;
    let after = Math.min(full.length, end + CONTEXT);
    if (lowSurrogate(full, after)) after -= 1;
    if (lowSurrogate(full, start)) start -= 1;
    latest.current.onComment({ exact: full.slice(start, end), prefix: full.slice(before, start), suffix: full.slice(end, after), startUtf16: start, endUtf16: end, versionHash: null, headingSlug: null });
  };

  useEffect(() => () => { clearTimeout(timer.current); clearTimeout(cursorTimer.current); }, []);

  useImperativeHandle(ref, () => ({
    commit,
    focus: at => editor?.commands.focus(at ?? "end"),
  }), [commit, editor]);

  const saveMath = (latex: string) => {
    if (!editor || !math) return;
    const chain = editor.chain().focus();
    if (math.existing) {
      if (math.kind === "inline") chain.updateInlineMath({ latex, pos: math.pos });
      else chain.updateBlockMath({ latex, pos: math.pos });
    } else {
      if (math.replace) chain.deleteRange(math.replace);
      const pos = math.replace?.from ?? math.pos;
      if (math.kind === "inline") chain.insertInlineMath({ latex, pos });
      else chain.insertBlockMath({ latex, pos });
    }
    chain.run();
    setMath(null);
  };
  const removeMath = () => {
    if (!editor || !math) return;
    if (math.kind === "inline") editor.chain().focus().deleteInlineMath({ pos: math.pos }).run();
    else editor.chain().focus().deleteBlockMath({ pos: math.pos }).run();
    setMath(null);
  };

  return <EditorPagesContext.Provider value={props.pages}>
    <div ref={area} className="relative -ml-14 pl-14">
      {uploading && <p role="status" className="m-0 mb-2 text-meta text-muted-foreground">Adding {uploading}…</p>}
      <EditorContent editor={editor} />
      {editor && <BlockHandle editor={editor} area={area} />}
      {editor && <SelectionToolbar editor={editor} onComment={props.onComment ? quoteSelection : undefined} onMath={() => {
        const { from, to } = editor.state.selection;
        openMath("inline", from, editor.state.doc.textBetween(from, to), false, { from, to });
      }} />}
      {slash && <SlashMenu ref={slashMenu} state={slash} />}
      {wiki && <WikiMenu ref={wikiMenu} state={wiki} />}
      <AppPicker open={appAt !== null} onClose={() => { setAppAt(null); editor?.commands.focus(); }} onPick={appId => {
        const at = appAt;
        setAppAt(null);
        if (!editor || at === null) return;
        const fence = appBlockFence(appId, newAppBlockId(appId));
        editor.chain().focus().insertContentAt(Math.min(at, editor.state.doc.content.size), { type: "codeBlock", attrs: { language: fence.language }, content: [{ type: "text", text: fence.text }] }).run();
      }} />
      {math && <MathPopover key={`${math.pos}-${math.existing}`} edit={math} onSave={saveMath} onRemove={removeMath} onClose={() => { setMath(null); editor?.commands.focus(); }} />}
      <input
        ref={files}
        type="file"
        accept={ASSET_TYPES.join(",")}
        multiple
        hidden
        aria-hidden="true"
        tabIndex={-1}
        onChange={event => {
          const list = Array.from(event.target.files ?? []);
          event.target.value = "";
          if (list.length && editor) void insertImages(list, imageAt.current ?? editor.state.selection.from);
        }}
      />
    </div>
  </EditorPagesContext.Provider>;
});
