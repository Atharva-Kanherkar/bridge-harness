import type { ComposerAttachment } from "./pasteAttachments";
import { addReplyTarget, sameReplyTarget, type ReplyTarget } from "./replyTo";
import type { DraftImages } from "./draftImages";
import { parseDraftFile, writeDraftFile, type NewChatChoices, type StoredDraft } from "./draftFile";

/** What the chat composer holds for one chat: words, pasted images, and what it answers. */
export interface ComposerDraft {
  text: string;
  attachments: ComposerAttachment[];
  /** The replies and cited passages the next message answers, in the order they were chosen. Never empty when present. */
  replyTo?: ReplyTarget[];
  /** The new chat only: the project, model and mode picked for it. */
  newChat?: NewChatChoices;
}

export const EMPTY_DRAFT: ComposerDraft = { text: "", attachments: [] };

export function isEmptyDraft(draft: ComposerDraft): boolean {
  return !draft.text.trim() && draft.attachments.length === 0 && !draft.replyTo?.length;
}

/** The targets a draft keeps once a send has carried `sent`: ones chosen since stay. */
export function withoutSentReply(current: readonly ReplyTarget[] | undefined, sent: readonly ReplyTarget[] | undefined): ReplyTarget[] | undefined {
  const kept = (current ?? []).filter(target => !sent?.some(item => sameReplyTarget(item, target)));
  return kept.length ? kept : undefined;
}

/**
 * A failed send's targets go back first, in their order, then the ones chosen
 * while it was in flight. None is added twice, and a whole-message Reply chosen
 * since takes the place of the failed one.
 */
export function mergeFailedReply(current: readonly ReplyTarget[] | undefined, failed: readonly ReplyTarget[] | undefined): ReplyTarget[] | undefined {
  const merged = (current ?? []).reduce<ReplyTarget[]>(addReplyTarget, [...(failed ?? [])]);
  return merged.length ? merged : undefined;
}

function withReply(draft: ComposerDraft, replyTo: ReplyTarget[] | undefined): ComposerDraft {
  return replyTo?.length ? { ...draft, replyTo } : draft;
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

/** The slot of the chat that does not exist yet. Session ids are UUIDs, so no chat can take it. */
export const NEW_CHAT_DRAFT = "new-chat";

export const DRAFTS_KEY = "bridge.chat.drafts.v1";

/** How long typing rests before a draft is saved. */
export const DRAFT_SAVE_MS = 300;

/** How long startup waits for saved images before it shows the words without them. */
export const IMAGE_LOAD_LIMIT_MS = 3000;

export interface DraftStorage {
  /** The computer whose chats these are. Session ids of another one mean nothing here. */
  machine?: string;
  images?: DraftImages;
}

const sameAttachments = (left: readonly ComposerAttachment[], right: readonly ComposerAttachment[]) =>
  left.length === right.length && left.every((attachment, index) => attachment.id === right[index].id);

const sameDraft = (left: ComposerDraft, right: ComposerDraft) =>
  left.text === right.text
  && sameAttachments(left.attachments, right.attachments)
  && (left.replyTo ?? []).length === (right.replyTo ?? []).length
  && (left.replyTo ?? []).every((target, index) => sameReplyTarget(target, right.replyTo![index]))
  && JSON.stringify(left.newChat) === JSON.stringify(right.newChat);

/**
 * Every unsent draft: one per chat, and one for the new chat.
 *
 * Constructed with `storage`, drafts are saved on this device and survive a
 * restart. Words are saved shortly after typing stops, images on their own so
 * typing never rewrites them. Each save changes only the drafts this window
 * touched, so a second window's drafts stay.
 */
export class ComposerDrafts {
  /** Whether a chat's draft may be written to disk: known, and not incognito. */
  maySave: (id: string) => boolean = () => true;

  private drafts = new Map<string, ComposerDraft>();
  private unsaved = new Set<string>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private listeners = new Set<() => void>();
  private held: ReadonlySet<string> = new Set();
  private imageKeys = new Map<string, Set<string>>();
  private refusedImages: ReadonlySet<string> = new Set();
  /** Saved images startup has not read back yet, by draft. */
  private unread = new Map<string, string[]>();
  private imageWork: Promise<void> = Promise.resolve();
  private readonly fileKey: string;
  private readonly imagePrefix: string;

  constructor(private readonly storage?: DraftStorage) {
    this.fileKey = storage?.machine ? `${DRAFTS_KEY}:${storage.machine}` : DRAFTS_KEY;
    this.imagePrefix = `${storage?.machine ?? ""}|`;
    if (!storage) return;
    for (const [id, stored] of this.readFile()) {
      this.drafts.set(id, {
        text: stored.text,
        attachments: [],
        ...(stored.replyTo ? { replyTo: stored.replyTo } : {}),
        ...(stored.newChat ? { newChat: stored.newChat } : {}),
      });
      if (stored.imageIds.length > 0) {
        this.unread.set(id, stored.imageIds);
        this.imageKeys.set(id, new Set(stored.imageIds));
      }
    }
    this.held = new Set(this.drafts.keys());
  }

  /** Hold a chat's draft. An empty one is forgotten rather than stored. */
  put(id: string, draft: ComposerDraft): void {
    const current = this.drafts.get(id);
    if (isEmptyDraft(draft)) {
      if (!current) return;
      this.drafts.delete(id);
      this.unread.delete(id);
    } else {
      if (current && sameDraft(current, draft)) return;
      this.drafts.set(id, draft);
    }
    this.touched(id);
  }

  peek(id: string): ComposerDraft {
    return this.drafts.get(id) ?? EMPTY_DRAFT;
  }

  /** Drop drafts of chats that no longer exist, images included. The new chat's stays. */
  retain(sessionIds: ReadonlySet<string>): void {
    for (const id of [...this.drafts.keys()]) {
      if (id !== NEW_CHAT_DRAFT && !sessionIds.has(id)) this.put(id, EMPTY_DRAFT);
    }
  }

  get size(): number {
    return this.drafts.size;
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  /** Ids that hold a draft. The set is replaced only when a draft appears or goes. */
  ids = (): ReadonlySet<string> => this.held;

  /** Drafts with an image that could not be saved: it lasts until Bridge closes. */
  withRefusedImages = (): ReadonlySet<string> => this.refusedImages;

  /** Whether some drafts still wait for their saved images. */
  get awaitsImages(): boolean {
    return this.unread.size > 0;
  }

  /**
   * Read the saved images back into their drafts, then remove images no draft
   * names. A read that fails or takes too long leaves them saved, so the next
   * start can try again.
   */
  async loadImages(): Promise<void> {
    const images = this.storage?.images;
    if (!images) return;
    const wanted = [...this.unread].flatMap(([id, imageIds]) => imageIds.map(imageId => this.imageKey(id, imageId)));
    let limit: ReturnType<typeof setTimeout> | undefined;
    try {
      const found = wanted.length === 0 ? new Map<string, ComposerAttachment>() : await Promise.race([
        images.load(wanted),
        new Promise<never>((_, reject) => { limit = setTimeout(() => reject(new Error("Reading draft images took too long.")), IMAGE_LOAD_LIMIT_MS); }),
      ]);
      for (const [id, imageIds] of this.unread) {
        const draft = this.drafts.get(id);
        if (!draft) continue;
        const saved = imageIds.flatMap(imageId => found.get(this.imageKey(id, imageId)) ?? []);
        this.unread.delete(id);
        this.put(id, { ...draft, attachments: mergeFailedAttachments(draft.attachments, saved) });
      }
      const named = new Set([...this.readFile()].flatMap(([id, stored]) => stored.imageIds.map(imageId => this.imageKey(id, imageId))));
      const stray = (await images.keys()).filter(key => key.startsWith(this.imagePrefix) && !named.has(key));
      if (stray.length > 0) await images.remove(stray);
    } catch {
      return;
    } finally {
      clearTimeout(limit);
    }
  }

  /** Save what changed now, without waiting for typing to rest. */
  flush = (): void => {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.storage || this.unsaved.size === 0) return;
    const before = this.readFile();
    const after = new Map(before);
    const written: string[] = [];
    for (const id of this.unsaved) {
      const draft = this.drafts.get(id);
      if (!draft) after.delete(id);
      else if (this.maySave(id)) after.set(id, this.stored(id, draft));
      else continue;
      written.push(id);
    }
    if (written.length === 0) return;
    if (this.writeFile(after)) {
      for (const id of written) this.unsaved.delete(id);
    } else {
      // No room for the new words. A sent or discarded draft must still go,
      // or the next start would bring it back.
      for (const id of written) if (!this.drafts.has(id)) before.delete(id);
      if (this.writeFile(before)) for (const id of written) if (!this.drafts.has(id)) this.unsaved.delete(id);
    }
    for (const id of written) this.saveImages(id);
  };

  /** Settles once every image save and removal so far is done. */
  imagesSettled(): Promise<void> {
    return this.imageWork;
  }

  private touched(id: string): void {
    if (this.held.has(id) !== this.drafts.has(id)) this.held = new Set(this.drafts.keys());
    for (const listener of this.listeners) listener();
    if (!this.storage) return;
    this.unsaved.add(id);
    clearTimeout(this.timer);
    this.timer = setTimeout(this.flush, DRAFT_SAVE_MS);
  }

  private stored(id: string, draft: ComposerDraft): StoredDraft {
    return {
      text: draft.text,
      imageIds: [...(this.unread.get(id) ?? []), ...draft.attachments.map(attachment => attachment.id)],
      ...(draft.replyTo ? { replyTo: draft.replyTo } : {}),
      ...(draft.newChat ? { newChat: draft.newChat } : {}),
    };
  }

  private readFile(): Map<string, StoredDraft> {
    try {
      return parseDraftFile(localStorage.getItem(this.fileKey));
    } catch {
      return new Map();
    }
  }

  private writeFile(drafts: ReadonlyMap<string, StoredDraft>): boolean {
    try {
      if (drafts.size === 0) localStorage.removeItem(this.fileKey);
      else localStorage.setItem(this.fileKey, writeDraftFile(drafts));
      return true;
    } catch {
      return false;
    }
  }

  private imageKey(id: string, imageId: string): string {
    return `${this.imagePrefix}${id}|${imageId}`;
  }

  private saveImages(id: string): void {
    const images = this.storage?.images;
    if (!images) return;
    const known = this.imageKeys.get(id) ?? new Set<string>();
    const wanted = this.drafts.get(id)?.attachments ?? [];
    const keep = new Set([...wanted.map(attachment => attachment.id), ...(this.unread.get(id) ?? [])]);
    const added = wanted.filter(attachment => !known.has(attachment.id));
    const dropped = [...known].filter(imageId => !keep.has(imageId));
    if (keep.size === 0) this.imageKeys.delete(id);
    else this.imageKeys.set(id, keep);
    if (keep.size === 0) this.markRefused(id, false);
    if (added.length === 0 && dropped.length === 0) return;
    this.imageWork = this.imageWork.then(async () => {
      if (dropped.length > 0) await images.remove(dropped.map(imageId => this.imageKey(id, imageId))).catch(() => undefined);
      const refused: string[] = [];
      for (const attachment of added) {
        await images.save(this.imageKey(id, attachment.id), attachment).catch(() => { refused.push(attachment.id); });
      }
      const current = this.imageKeys.get(id);
      for (const imageId of refused) current?.delete(imageId);
      if (added.length > 0) this.markRefused(id, refused.length > 0 && this.drafts.has(id));
    });
  }

  private markRefused(id: string, refused: boolean): void {
    if (this.refusedImages.has(id) === refused) return;
    const next = new Set(this.refusedImages);
    if (refused) next.add(id);
    else next.delete(id);
    this.refusedImages = next;
    for (const listener of this.listeners) listener();
  }
}
