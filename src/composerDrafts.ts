import type { ComposerAttachment } from "./pasteAttachments";
import type { ReplyTarget } from "./replyTo";

/** What the chat composer holds for one chat: words, pasted images, and the reply it answers. */
export interface ComposerDraft {
  text: string;
  attachments: ComposerAttachment[];
  /** The earlier agent reply the next message answers, kept with its chat like the words. */
  replyTo?: ReplyTarget;
}

export const EMPTY_DRAFT: ComposerDraft = { text: "", attachments: [] };

export function isEmptyDraft(draft: ComposerDraft): boolean {
  return !draft.text.trim() && draft.attachments.length === 0 && !draft.replyTo;
}

/** Whether two targets are the same reply, so a send only consumes the one it carried. */
export function sameReplyTarget(left: ReplyTarget | undefined, right: ReplyTarget | undefined): boolean {
  return !!left && !!right && left.entryId === right.entryId && left.excerpt === right.excerpt;
}

/** The reply a draft keeps once a send has carried `sent`: a newer target set since stays. */
export function withoutSentReply(current: ReplyTarget | undefined, sent: ReplyTarget | undefined): ReplyTarget | undefined {
  return sameReplyTarget(current, sent) ? undefined : current;
}

/** A failed send's reply goes back, unless another one was chosen while it was in flight. */
export function mergeFailedReply(current: ReplyTarget | undefined, failed: ReplyTarget | undefined): ReplyTarget | undefined {
  return current ?? failed;
}

function withReply(draft: ComposerDraft, replyTo: ReplyTarget | undefined): ComposerDraft {
  return replyTo ? { ...draft, replyTo } : draft;
}

/** Between restored words and the typing that came after them. */
const RESTORE_SEPARATOR = "\n\n";

/**
 * Put a failed send's words back without overwriting what the user typed since.
 *
 * Into an empty composer the failed words simply return. Otherwise they go
 * first, a blank line, then the newer typing: the order they were written in,
 * and nothing either side wrote is dropped.
 */
export function mergeFailedText(current: string, failed: string): string {
  if (!current.trim()) return failed;
  if (!failed.trim()) return current;
  return `${failed.trim()}${RESTORE_SEPARATOR}${current}`;
}

/** A failed send's images go back first; one already there is not added twice. */
export function mergeFailedAttachments(current: readonly ComposerAttachment[], failed: readonly ComposerAttachment[]): ComposerAttachment[] {
  const restored = new Set(failed.map(attachment => attachment.id));
  return [...failed, ...current.filter(attachment => !restored.has(attachment.id))];
}

export function mergeFailedSend(current: ComposerDraft, failed: ComposerDraft): ComposerDraft {
  return withReply(
    { text: mergeFailedText(current.text, failed.text), attachments: mergeFailedAttachments(current.attachments, failed.attachments) },
    mergeFailedReply(current.replyTo, failed.replyTo),
  );
}

/**
 * The composer once a send has taken its words out of it.
 *
 * A send that finishes after an await (a shortcut opening its chat, a retry
 * after signing in) must not empty the composer wholesale: the user may have
 * typed on, or the failure may have put the words back ahead of newer typing.
 * Only the sent words go, and only as a whole leading run; anything after them,
 * or a draft that no longer starts with them, stays.
 */
export function withoutSentText(current: string, sent: string): string {
  const words = sent.trim();
  if (!words) return current;
  const typed = current.trimStart();
  if (!typed.startsWith(words)) return current;
  const rest = typed.slice(words.length);
  // "prev" never consumes the start of "previous".
  if (rest && !/^\s/.test(rest)) return current;
  return rest.replace(/^\s+/, "");
}

/** The composer's images once a send has taken its own; ones pasted since stay. */
export function withoutSentAttachments(current: readonly ComposerAttachment[], sent: readonly ComposerAttachment[]): ComposerAttachment[] {
  const ids = new Set(sent.map(attachment => attachment.id));
  return current.filter(attachment => !ids.has(attachment.id));
}

export function withoutSent(current: ComposerDraft, sent: ComposerDraft): ComposerDraft {
  return withReply(
    { text: withoutSentText(current.text, sent.text), attachments: withoutSentAttachments(current.attachments, sent.attachments) },
    withoutSentReply(current.replyTo, sent.replyTo),
  );
}

/**
 * Put a failed turn's words back to be added to, ahead of what is typed.
 *
 * Asking twice must not paste them twice: words that already lead the draft
 * are not added again.
 */
export function restoreFailedTurnText(current: string, failed: string): string {
  const leads = !!failed.trim() && withoutSentText(current, failed) !== current;
  return leads ? current : mergeFailedText(current, failed);
}

/**
 * A failed turn's images, read back from the transcript. They get fresh ids on
 * every read, so one already in the composer is recognised by its data.
 */
export function restoreFailedTurnAttachments(current: readonly ComposerAttachment[], failed: readonly ComposerAttachment[]): ComposerAttachment[] {
  const held = new Set(current.map(attachment => attachment.dataUri));
  return [...failed.filter(attachment => !held.has(attachment.dataUri)), ...current];
}

export function restoreFailedTurn(current: ComposerDraft, failed: ComposerDraft): ComposerDraft {
  return withReply(
    { text: restoreFailedTurnText(current.text, failed.text), attachments: restoreFailedTurnAttachments(current.attachments, failed.attachments) },
    mergeFailedReply(current.replyTo, failed.replyTo),
  );
}

/**
 * Drafts of the chats not on screen. The one on screen lives in the composer's
 * own state; this holds the rest until their chat is opened again.
 *
 * Kept in memory only, like the composer itself: a restart starts clean.
 */
export class ComposerDrafts {
  private drafts = new Map<string, ComposerDraft>();

  /** Hold a chat's draft. An empty one is forgotten rather than stored. */
  put(sessionId: string, draft: ComposerDraft): void {
    if (isEmptyDraft(draft)) this.drafts.delete(sessionId);
    else this.drafts.set(sessionId, draft);
  }

  /** Hand a chat's draft back to the composer, which owns it from then on. */
  take(sessionId: string): ComposerDraft {
    const draft = this.drafts.get(sessionId) ?? EMPTY_DRAFT;
    this.drafts.delete(sessionId);
    return draft;
  }

  peek(sessionId: string): ComposerDraft {
    return this.drafts.get(sessionId) ?? EMPTY_DRAFT;
  }

  /** Drop drafts of chats that no longer exist, images included. */
  retain(sessionIds: ReadonlySet<string>): void {
    for (const id of this.drafts.keys()) if (!sessionIds.has(id)) this.drafts.delete(id);
  }

  get size(): number {
    return this.drafts.size;
  }
}

/**
 * One draft held outside the screen that edits it, so leaving the screen keeps
 * it. New chat uses one: it has no session for `ComposerDrafts` to key it by.
 */
export class HeldDraft {
  private draft = EMPTY_DRAFT;
  private edits = 0;
  private listeners = new Set<(draft: ComposerDraft) => void>();

  get current(): ComposerDraft {
    return this.draft;
  }

  /** Counts text edits, an edit away and back in one React batch included: dictation must see both. */
  get textRevision(): number {
    return this.edits;
  }

  update(change: (current: ComposerDraft) => ComposerDraft): void {
    const next = change(this.draft);
    if (next.text !== this.draft.text) this.edits += 1;
    this.draft = next;
    for (const listener of this.listeners) listener(next);
  }

  /** Calls `listener` with the draft now and after every change. */
  subscribe(listener: (draft: ComposerDraft) => void): () => void {
    this.listeners.add(listener);
    listener(this.draft);
    return () => { this.listeners.delete(listener); };
  }
}
