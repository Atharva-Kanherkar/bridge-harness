import type { ArrangeChatsParams, ChatLayout } from "./protocol/generated/protocol";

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

export function arrangeLayout(layout: ChatLayout, params: ArrangeChatsParams, isChat: (id: string) => boolean = () => true): ChatLayout {
  const pinned = params.pinned ? chatsOnly(params.pinned, isChat) : layout.pinned;
  if (!params.order) return { pinned, order: layout.order };
  const front = chatsOnly(params.order, isChat);
  const named = new Set(front);
  return { pinned, order: [...front, ...layout.order.filter(id => !named.has(id))] };
}
