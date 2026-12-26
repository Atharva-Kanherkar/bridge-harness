// Every extension the page editor loads, in one place so the editor and the
// tests build the same schema and the same Markdown.

import type { AnyExtension } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import CodeBlock from "@tiptap/extension-code-block";
import { Markdown } from "@tiptap/markdown";
import { TaskItem, TaskList } from "@tiptap/extension-list";
import { TableKit } from "@tiptap/extension-table";
import Image from "@tiptap/extension-image";
import { Placeholder } from "@tiptap/extensions";
import { Callout, DatabaseEmbed, NoteBlockMath, NoteInlineMath, PageLink, RawBlock, Toggle, ToggleContent, ToggleSummary, WikiLink } from "./blocks";

/**
 * The code block, written with a fence longer than the longest backtick run
 * in its body, so an HTML or Markdown block holding three backticks stays one
 * block. TipTap's own always writes three.
 */
export const FencedCodeBlock = CodeBlock.extend({
  renderMarkdown: (node, helpers) => {
    const language = String(node.attrs?.language ?? "");
    const body = node.content ? helpers.renderChildren(node.content) : "";
    const longest = Math.max(0, ...(body.match(/`+/g) ?? []).map(run => run.length));
    const fence = "`".repeat(Math.max(3, longest + 1));
    return `${fence}${language}\n${body}\n${fence}`;
  },
});

export interface NoteSchemaOptions {
  placeholder?: string;
  /** Click on a math formula: edit it. */
  onMathClick?: (kind: "inline" | "block", latex: string, pos: number) => void;
  /** Extra extensions (menus, node views) that change no Markdown. */
  extra?: AnyExtension[];
  image?: typeof Image;
  pageLink?: typeof PageLink;
  databaseEmbed?: typeof DatabaseEmbed;
  wikiLink?: typeof WikiLink;
  callout?: typeof Callout;
  /** The code block; the editor's draws Mermaid, diagram, math and HTML fences. */
  codeBlock?: typeof CodeBlock;
}

export function noteExtensions({ placeholder, onMathClick, extra = [], image = Image, pageLink = PageLink, databaseEmbed = DatabaseEmbed, wikiLink = WikiLink, callout = Callout, codeBlock = FencedCodeBlock }: NoteSchemaOptions = {}): AnyExtension[] {
  return [
    StarterKit.configure({
      heading: { levels: [1, 2, 3] },
      link: { openOnClick: false, autolink: true, linkOnPaste: true },
      dropcursor: { width: 2, class: "note-dropcursor" },
      trailingNode: {},
      codeBlock: false,
    }),
    codeBlock,
    Markdown.configure({ indentation: { style: "space", size: 2 }, markedOptions: { gfm: true } }),
    TaskList,
    TaskItem.configure({ nested: true }),
    TableKit.configure({ table: { resizable: false } }),
    image.configure({ inline: false, allowBase64: false }),
    NoteInlineMath.configure({ katexOptions: { throwOnError: false }, onClick: (node, pos) => onMathClick?.("inline", node.attrs.latex, pos) }),
    NoteBlockMath.configure({ katexOptions: { throwOnError: false, displayMode: true }, onClick: (node, pos) => onMathClick?.("block", node.attrs.latex, pos) }),
    callout,
    Toggle.configure({ persist: true, HTMLAttributes: { class: "note-toggle" } }),
    ToggleSummary,
    ToggleContent,
    pageLink,
    databaseEmbed,
    wikiLink,
    RawBlock,
    Placeholder.configure({
      placeholder: ({ node, editor }) => {
        if (node.type.name === "heading") return `Heading ${node.attrs.level}`;
        if (node.type.name === "detailsSummary") return "Toggle";
        return editor.isEmpty ? placeholder ?? "Write, or press / for blocks" : "Press / for blocks";
      },
      showOnlyCurrent: true,
      includeChildren: true,
    }),
    ...extra,
  ];
}
