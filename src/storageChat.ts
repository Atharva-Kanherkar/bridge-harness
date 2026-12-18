export const STORAGE_CHAT_KEY = "bridge.storage.chatId.v2";
export const STORAGE_CHAT_TITLE = "Storage";
export const STORAGE_CHAT_PURPOSE = "storage";

export function readStorageChatId(): string | null {
  if (typeof localStorage === "undefined") return null;
  return localStorage.getItem(STORAGE_CHAT_KEY);
}

export function writeStorageChatId(id: string): void {
  if (typeof localStorage === "undefined") return;
  localStorage.setItem(STORAGE_CHAT_KEY, id);
}

export const STORAGE_CHAT_HISTORY_KEY = "bridge.storage.chatHistory.v1";
const HISTORY_LIMIT = 20;

export function readStorageChatHistory(): string[] {
  if (typeof localStorage === "undefined") return [];
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(STORAGE_CHAT_HISTORY_KEY) ?? "[]");
    const ids = Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === "string") : [];
    const current = readStorageChatId();
    return current && !ids.includes(current) ? [current, ...ids] : ids;
  } catch { return []; }
}

export function rememberStorageChat(id: string): string[] {
  const next = [id, ...readStorageChatHistory().filter(item => item !== id)].slice(0, HISTORY_LIMIT);
  writeStorageChatId(id);
  if (typeof localStorage !== "undefined") localStorage.setItem(STORAGE_CHAT_HISTORY_KEY, JSON.stringify(next));
  return next;
}
