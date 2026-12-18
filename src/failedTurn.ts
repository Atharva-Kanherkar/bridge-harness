import type { ConversationItem } from "./conversation";

export interface FailedTurn {
  errorKey: string;
  prompt: ConversationItem;
}

export function failedTurn(items: readonly ConversationItem[]): FailedTurn | null {
  let errorKey: string | undefined;
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (errorKey === undefined) {
      if (item.type === "error" && item.status === "retrying") continue;
      if (item.type === "error" && item.status !== "degraded") { errorKey = item.key; continue; }
      if (item.type === "message") return null;
      continue;
    }
    if (item.type === "message" && item.role === "user") return { errorKey, prompt: item };
  }
  return null;
}
