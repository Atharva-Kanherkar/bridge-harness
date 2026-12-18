import { useEffect, useRef } from "react";
import { Compartment, EditorState, Transaction, type Extension } from "@codemirror/state";
import { EditorView, keymap, lineNumbers, highlightActiveLine, highlightActiveLineGutter, drawSelection, rectangularSelection, crosshairCursor, highlightSpecialChars } from "@codemirror/view";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { bracketMatching, foldGutter, foldKeymap, indentOnInput, indentUnit, syntaxHighlighting } from "@codemirror/language";
import { closeBrackets, closeBracketsKeymap } from "@codemirror/autocomplete";
import { highlightSelectionMatches, search, searchKeymap } from "@codemirror/search";
import { languageFromPath } from "../highlight";
import { bridgeHighlighter } from "./highlighter";
import { loadLanguage } from "./language";
import { useLatest } from "../../useLatest";

function baseExtensions(onSave: () => void): Extension[] {
  return [
    lineNumbers(),
    highlightActiveLineGutter(),
    highlightSpecialChars(),
    history(),
    foldGutter(),
    drawSelection(),
    EditorState.allowMultipleSelections.of(true),
    indentOnInput(),
    indentUnit.of("  "),
    syntaxHighlighting(bridgeHighlighter),
    bracketMatching(),
    closeBrackets(),
    rectangularSelection(),
    crosshairCursor(),
    highlightActiveLine(),
    highlightSelectionMatches(),
    search({ top: true }),
    EditorView.lineWrapping,
    keymap.of([
      { key: "Mod-s", preventDefault: true, run: () => (onSave(), true) },
      ...closeBracketsKeymap,
      ...defaultKeymap,
      ...searchKeymap,
      ...historyKeymap,
      ...foldKeymap,
      indentWithTab,
    ]),
  ];
}

export function minimalReplacement(before: string, after: string): { from: number; to: number; insert: string } | null {
  if (before === after) return null;
  let start = 0;
  const shortest = Math.min(before.length, after.length);
  while (start < shortest && before.charCodeAt(start) === after.charCodeAt(start)) start += 1;
  let endBefore = before.length;
  let endAfter = after.length;
  while (endBefore > start && endAfter > start && before.charCodeAt(endBefore - 1) === after.charCodeAt(endAfter - 1)) {
    endBefore -= 1;
    endAfter -= 1;
  }
  return { from: start, to: endBefore, insert: after.slice(start, endAfter) };
}

export function lineSeparatorOf(text: string): "\r\n" | undefined {
  if (!text.includes("\r\n")) return undefined;
  return text.replace(/\r\n/g, "").search(/[\r\n]/) === -1 ? "\r\n" : undefined;
}

export function CodeEditor({ docKey, doc, path, readOnly = false, visible = true, revealLine, syncDoc, onChange, onSave, className }: {
  docKey: string;
  doc: string;
  path: string;
  readOnly?: boolean;
  visible?: boolean;
  revealLine?: { line: number; nonce: number };
  syncDoc?: { text: string; version: number };
  onChange: (value: string) => void;
  onSave: () => void;
  className?: string;
}) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView>();
  const handlers = useLatest({ onChange, onSave });

  const syncSeen = useRef(syncDoc?.version ?? 0);
  const separator = useRef<string | undefined>(undefined);

  useEffect(() => {
    if (!host.current) return;
    syncSeen.current = syncDoc?.version ?? 0;
    separator.current = lineSeparatorOf(doc);
    const language = new Compartment();
    const editor = new EditorView({
      parent: host.current,
      state: EditorState.create({
        doc,
        extensions: [
          ...baseExtensions(() => handlers.current.onSave()),
          ...(separator.current ? [EditorState.lineSeparator.of(separator.current)] : []),
          language.of([]),
          EditorState.readOnly.of(readOnly),
          EditorView.editable.of(!readOnly),
          EditorView.updateListener.of(update => {
            if (update.docChanged) handlers.current.onChange(update.state.sliceDoc());
          }),
        ],
      }),
    });
    view.current = editor;
    let live = true;
    void loadLanguage(languageFromPath(path)).then(support => {
      if (live && support) editor.dispatch({ effects: language.reconfigure(support) });
    });
    return () => {
      live = false;
      editor.destroy();
      view.current = undefined;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [docKey]);

  useEffect(() => {
    if (visible) view.current?.requestMeasure();
  }, [visible]);

  useEffect(() => {
    const editor = view.current;
    if (!editor || !syncDoc || syncDoc.version === syncSeen.current) return;
    syncSeen.current = syncDoc.version;
    const change = minimalReplacement(editor.state.doc.toString(), syncDoc.text.replace(/\r\n?/g, "\n"));
    if (!change) return;
    const insert = separator.current ? change.insert.replace(/\n/g, separator.current) : change.insert;
    editor.dispatch({ changes: { ...change, insert }, annotations: Transaction.addToHistory.of(false) });
  }, [syncDoc]);

  const revealSeen = useRef(0);
  useEffect(() => {
    const editor = view.current;
    if (!editor || !revealLine || revealLine.nonce === revealSeen.current) return;
    revealSeen.current = revealLine.nonce;
    const line = Math.min(Math.max(revealLine.line, 1), editor.state.doc.lines);
    const position = editor.state.doc.line(line).from;
    editor.dispatch({
      selection: { anchor: position },
      effects: EditorView.scrollIntoView(position, { y: "center" }),
    });
  }, [revealLine]);

  return <div ref={host} className={className} />;
}
