// The chat list's layout outside the desktop app (the dev server, component
// tests): pins and the manual order kept in memory for the page's life, with
// the rule core applies.
import { arrangeLayout, sameIds } from "./chatLayoutRules";
import type { ArrangeChatsParams, ChatLayout } from "./protocol/generated/protocol";

let layout: ChatLayout = { pinned: [], order: [] };
const listeners = new Set<() => void>();

export function mockChatLayout(): ChatLayout {
  return structuredClone(layout);
}

export function mockArrangeChats(params: ArrangeChatsParams, isChat: (id: string) => boolean): ChatLayout {
  const next = arrangeLayout(layout, params, isChat);
  if (!sameIds(next.pinned, layout.pinned) || !sameIds(next.order, layout.order)) {
    layout = next;
    for (const listener of [...listeners]) listener();
  }
  return mockChatLayout();
}

export function onMockChatLayoutChanged(handler: () => void): () => void {
  listeners.add(handler);
  return () => { listeners.delete(handler); };
}

/** Tests start from an empty layout. */
export function resetMockChatLayout(): void {
  layout = { pinned: [], order: [] };
}
