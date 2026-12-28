import type { ComposerAttachment } from "./pasteAttachments";

/** Where a draft's attachments are saved. Text goes to `localStorage`, which is too small for images. */
export interface DraftImages {
  save(key: string, attachment: ComposerAttachment): Promise<void>;
  /** The saved attachments among `keys`; one that is gone or unreadable is left out. */
  load(keys: readonly string[]): Promise<Map<string, ComposerAttachment>>;
  remove(keys: readonly string[]): Promise<void>;
  keys(): Promise<string[]>;
}

const DATABASE = "bridge-drafts";
const STORE = "images";

export function parseStoredAttachment(value: unknown): ComposerAttachment | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { id, mediaType, dataUri, window } = value as Record<string, unknown>;
  if (typeof id !== "string" || typeof mediaType !== "string" || typeof dataUri !== "string") return undefined;
  if (dataUri && !dataUri.startsWith("data:")) return undefined;
  const attachment = { id, mediaType, dataUri };
  if (!window || typeof window !== "object") return dataUri ? attachment : undefined;
  const { appName, bundleId, windowTitle, text } = window as Record<string, unknown>;
  if (typeof appName !== "string" || typeof bundleId !== "string" || typeof windowTitle !== "string") return undefined;
  if (text !== null && typeof text !== "string") return undefined;
  return { ...attachment, window: { appName, bundleId, windowTitle, text } };
}

const settled = <T>(request: IDBRequest<T>) => new Promise<T>((resolve, reject) => {
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});

const committed = (transaction: IDBTransaction) => new Promise<void>((resolve, reject) => {
  transaction.oncomplete = () => resolve();
  transaction.onerror = () => reject(transaction.error);
  transaction.onabort = () => reject(transaction.error);
});

/** Drafts' images in this browser's IndexedDB. Every call rejects when it is blocked or full. */
export function indexedDbDraftImages(): DraftImages {
  let opening: Promise<IDBDatabase> | undefined;
  const open = () => {
    opening ??= new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(DATABASE, 1);
      request.onupgradeneeded = () => { request.result.createObjectStore(STORE); };
      request.onblocked = () => reject(new Error("The draft image store is in use."));
      settled(request).then(resolve, reject);
    }).then(database => {
      database.onclose = () => { opening = undefined; };
      return database;
    }, error => {
      opening = undefined;
      throw error;
    });
    return opening;
  };
  return {
    async save(key, attachment) {
      const transaction = (await open()).transaction(STORE, "readwrite");
      transaction.objectStore(STORE).put(attachment, key);
      await committed(transaction);
    },
    async load(keys) {
      const store = (await open()).transaction(STORE).objectStore(STORE);
      const values = await Promise.all(keys.map(key => settled<unknown>(store.get(key))));
      const found = new Map<string, ComposerAttachment>();
      values.forEach((value, index) => {
        const attachment = parseStoredAttachment(value);
        if (attachment) found.set(keys[index], attachment);
      });
      return found;
    },
    async remove(keys) {
      const transaction = (await open()).transaction(STORE, "readwrite");
      for (const key of keys) transaction.objectStore(STORE).delete(key);
      await committed(transaction);
    },
    async keys() {
      const store = (await open()).transaction(STORE).objectStore(STORE);
      return (await settled(store.getAllKeys())).filter(key => typeof key === "string");
    },
  };
}
