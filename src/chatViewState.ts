/**
 * What a reader opened or closed in a chat (an activity group, a tool call's
 * output, a failed run narrowed to its failures), kept across switches so a
 * return looks the way they left it.
 *
 * Module scope, like the transcript's read positions: the transcript unmounts
 * on every switch and the record has to outlive it. Bounded on both axes, so
 * a day of switching between many long chats holds a few thousand small
 * values at most. A chat that falls out simply reopens with its defaults.
 */
export class ChatViewState {
  private chats = new Map<string, Map<string, unknown>>();
  constructor(private maxChats = 64, private maxPerChat = 256) {}

  get<T>(chatId: string, key: string): T | undefined {
    return this.chats.get(chatId)?.get(key) as T | undefined;
  }

  set(chatId: string, key: string, value: unknown) {
    let chat = this.chats.get(chatId);
    if (chat) this.chats.delete(chatId);
    else chat = new Map();
    // Most recent last, for both the chat and the choice within it.
    this.chats.set(chatId, chat);
    chat.delete(key);
    chat.set(key, value);
    while (chat.size > this.maxPerChat) chat.delete(chat.keys().next().value!);
    while (this.chats.size > this.maxChats) this.chats.delete(this.chats.keys().next().value!);
  }

  forget(chatId: string) {
    this.chats.delete(chatId);
  }

  clear() {
    this.chats.clear();
  }

  get size() { return this.chats.size; }
  choices(chatId: string) { return this.chats.get(chatId)?.size ?? 0; }
}

export const chatViewState = new ChatViewState();

/** True while a chat's reader is scrolled up, absent while they follow the
 * newest message. The top of a long chat is trimmed only for a reader who
 * follows: a trim above someone reading moves their text, and WebKit loses
 * part of a scroll that is on its way. */
export const READING_BACK = "reading-back";
