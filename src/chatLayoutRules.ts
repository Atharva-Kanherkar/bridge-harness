// How an arrange changes the chat layout, the rule core applies (see
// `bridge_core::chat_layout::arrange`). The store uses it to show a drop at
// once, and the mock to answer as core would.
import type { ArrangeChatsParams, ChatLayout } from "./protocol/generated/protocol";

/** Each id once, in first place, and only those `isChat` accepts. */
function chatsOnly(ids: readonly string[], isChat: (id: string) => boolean): string[] {
  const seen = new Set<string>();
  return ids.filter(id => {
    if (seen.has(id) || !isChat(id)) return false;
    seen.add(id);
    return true;
  });
}

export function sameIds(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((id, index) => id === b[index]);
}

/** `pinned` replaces the pins; `order` moves those chats to the front of the
 *  manual order, and the chats already arranged keep their order after them. */
export function arrangeLayout(layout: ChatLayout, params: ArrangeChatsParams, isChat: (id: string) => boolean = () => true): ChatLayout {
  const pinned = params.pinned ? chatsOnly(params.pinned, isChat) : layout.pinned;
  if (!params.order) return { pinned, order: layout.order };
  const front = chatsOnly(params.order, isChat);
  const named = new Set(front);
  return { pinned, order: [...front, ...layout.order.filter(id => !named.has(id))] };
}
