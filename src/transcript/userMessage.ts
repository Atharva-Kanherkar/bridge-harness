// A sent message as the person wrote it, apart from what Bridge folded into
// the prompt for the agent: the reply it answers, a page's context, and keys.
// Pure, so the desktop and the phone take a message apart alike.

import { placeholderReference, SECRET_PLACEHOLDER } from "../apiKeys";
import { splitSnapshot } from "../diskSpace";
import { splitNotesContext } from "../notesContext";
import { parseReplyPrompt, type ReplyTarget } from "../replyTo";

/** A page's numbers or text that rode along with the message, folded away. */
export interface FoldedPage {
  kind: "storage" | "notes";
  body: string;
}

export interface UserMessageParts {
  reply: ReplyTarget | null;
  /** What the person typed. */
  words: string;
  page: FoldedPage | null;
}

export function userMessageParts(prompt: string): UserMessageParts {
  const parsed = parseReplyPrompt(prompt);
  const text = parsed ? parsed.text : prompt;
  const reply = parsed ? parsed.target : null;
  const storage = splitSnapshot(text);
  if (storage.snapshot !== null) return { reply, words: storage.text, page: { kind: "storage", body: storage.snapshot } };
  const notes = splitNotesContext(text);
  if (notes.context !== null) return { reply, words: notes.text, page: { kind: "notes", body: notes.context } };
  return { reply, words: text, page: null };
}

export type WordRun = { kind: "text"; text: string } | { kind: "key"; name: string; reference: string };

/** The words with each `[secret:…]` as a key: a saved key by its name, a pasted one as "API key". */
export function keyRuns(text: string): WordRun[] {
  return text.split(SECRET_PLACEHOLDER).flatMap((part): WordRun[] => {
    if (!part) return [];
    const reference = placeholderReference(part);
    if (!reference) return [{ kind: "text", text: part }];
    return [{ kind: "key", name: reference.startsWith("sec_") ? "API key" : reference, reference }];
  });
}
