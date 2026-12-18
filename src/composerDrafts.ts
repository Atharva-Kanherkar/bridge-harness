import type { ComposerAttachment } from "./pasteAttachments";
import type { ReplyTarget } from "./replyTo";

export interface ComposerDraft {
  text: string;
  attachments: ComposerAttachment[];
  replyTo?: ReplyTarget;
}

export const EMPTY_DRAFT: ComposerDraft = { text: "", attachments: [] };

export function isEmptyDraft(draft: ComposerDraft): boolean {
  return !draft.text.trim() && draft.attachments.length === 0 && !draft.replyTo;
}

export function sameReplyTarget(left: ReplyTarget | undefined, right: ReplyTarget | undefined): boolean {
  return !!left && !!right && left.entryId === right.entryId && left.excerpt === right.excerpt;
}

export function withoutSentReply(current: ReplyTarget | undefined, sent: ReplyTarget | undefined): ReplyTarget | undefined {
  return sameReplyTarget(current, sent) ? undefined : current;
}

export function mergeFailedReply(current: ReplyTarget | undefined, failed: ReplyTarget | undefined): ReplyTarget | undefined {
  return current ?? failed;
}

function withReply(draft: ComposerDraft, replyTo: ReplyTarget | undefined): ComposerDraft {
  return replyTo ? { ...draft, replyTo } : draft;
}

const RESTORE_SEPARATOR = "\n\n";

export function mergeFailedText(current: string, failed: string): string {
  if (!current.trim()) return failed;
  if (!failed.trim()) return current;
  return `${failed.trim()}${RESTORE_SEPARATOR}${current}`;
}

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

export function withoutSentText(current: string, sent: string): string {
  const words = sent.trim();
  if (!words) return current;
  const typed = current.trimStart();
  if (!typed.startsWith(words)) return current;
  const rest = typed.slice(words.length);
  if (rest && !/^\s/.test(rest)) return current;
  return rest.replace(/^\s+/, "");
}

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

export function restoreFailedTurnText(current: string, failed: string): string {
  const leads = !!failed.trim() && withoutSentText(current, failed) !== current;
  return leads ? current : mergeFailedText(current, failed);
}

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

export class ComposerDrafts {
  private drafts = new Map<string, ComposerDraft>();

  put(sessionId: string, draft: ComposerDraft): void {
    if (isEmptyDraft(draft)) this.drafts.delete(sessionId);
    else this.drafts.set(sessionId, draft);
  }

  take(sessionId: string): ComposerDraft {
    const draft = this.drafts.get(sessionId) ?? EMPTY_DRAFT;
    this.drafts.delete(sessionId);
    return draft;
  }

  peek(sessionId: string): ComposerDraft {
    return this.drafts.get(sessionId) ?? EMPTY_DRAFT;
  }

  retain(sessionIds: ReadonlySet<string>): void {
    for (const id of this.drafts.keys()) if (!sessionIds.has(id)) this.drafts.delete(id);
  }

  get size(): number {
    return this.drafts.size;
  }
}
