// Passages with comment threads, tinted in the page; a click opens the thread.

import { Extension } from "@tiptap/core";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";

export interface CommentRange {
  threadId: string;
  from: number;
  to: number;
}

export interface CommentHighlightState {
  ranges: CommentRange[];
  active: string | null;
}

export const commentHighlightsKey = new PluginKey<DecorationSet>("commentHighlights");

export interface CommentHighlightsOptions {
  /** A click on a tinted passage. */
  onOpen: (threadId: string) => void;
}

/** Set with `tr.setMeta(commentHighlightsKey, state)`; mapped through edits between. */
export const CommentHighlights = Extension.create<CommentHighlightsOptions>({
  name: "commentHighlights",
  addOptions: () => ({ onOpen: () => {} }),
  addProseMirrorPlugins() {
    const { onOpen } = this.options;
    return [
      new Plugin<DecorationSet>({
        key: commentHighlightsKey,
        state: {
          init: () => DecorationSet.empty,
          apply: (tr, set) => {
            const next = tr.getMeta(commentHighlightsKey) as CommentHighlightState | undefined;
            if (!next) return set.map(tr.mapping, tr.doc);
            const size = tr.doc.content.size;
            const list = next.ranges
              .filter(range => range.from < range.to && range.to <= size)
              .map(range => Decoration.inline(range.from, range.to, {
                class: range.threadId === next.active ? "note-comment-anchor is-active" : "note-comment-anchor",
                "data-thread": range.threadId,
              }, { threadId: range.threadId }));
            return DecorationSet.create(tr.doc, list);
          },
        },
        props: {
          decorations: state => commentHighlightsKey.getState(state),
          handleClick: (view, pos) => {
            const found = commentHighlightsKey.getState(view.state)?.find(pos, pos) ?? [];
            const threadId = (found[0]?.spec as { threadId?: string } | undefined)?.threadId;
            if (threadId) onOpen(threadId);
            return false;
          },
        },
      }),
    ];
  },
});
