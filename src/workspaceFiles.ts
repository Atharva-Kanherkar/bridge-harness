import { useEffect, useSyncExternalStore } from "react";
import type { Session, Workspace } from "./types";

/** The most folders whose lists are kept: 5,000 paths each at the core's cap. */
export const MAX_FILE_LISTS = 6;
/** A switch to a chat reuses its folder's list up to this age. */
export const SWITCH_MAX_AGE_MS = 60_000;
/** Typing `@` reuses it up to this one: the reader is about to pick a path. */
export const MENTION_MAX_AGE_MS = 5_000;

const NO_FILES: readonly string[] = [];

/** The folder the core lists for a chat: its own directory, else its workspace's. */
export const chatFolder = (session: Pick<Session, "cwd"> | undefined, workspace: Pick<Workspace, "path"> | undefined): string | undefined =>
  session ? (session.cwd ?? workspace?.path) || undefined : undefined;

interface FileList {
  files: readonly string[];
  /** When the scan behind `files` began. Absent until one succeeds, and after one fails. */
  readAt?: number;
  /** The chat it was last listed through: the core resolves the folder from it. */
  sessionId?: string;
  scanning: boolean;
  /** Something changed since the last scan began. */
  stale: boolean;
  /** The last value of each signal that says the folder changed. */
  seen: Map<string, string>;
}

const emptyList = (seen = new Map<string, string>()): FileList => ({ files: NO_FILES, scanning: false, stale: false, seen });

/**
 * Workspace file lists for `@file` suggestions and file links, kept by folder,
 * so chats that share a checkout share one list and one scan.
 */
export class WorkspaceFileCache {
  private readonly lists = new Map<string, FileList>();
  private readonly watchers = new Set<{ folder: string; sessionId: string }>();
  private readonly listeners = new Set<() => void>();

  constructor(
    private readonly scan: (sessionId: string) => Promise<string[]>,
    private readonly now: () => number = () => Date.now(),
  ) {}

  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  files(folder: string | undefined): readonly string[] {
    return (folder !== undefined && this.lists.get(folder)?.files) || NO_FILES;
  }

  /** Keep a folder's list fresh while a chat in it is on screen. */
  watch(folder: string, sessionId: string): () => void {
    const watcher = { folder, sessionId };
    this.watchers.add(watcher);
    this.freshen(folder, sessionId, SWITCH_MAX_AGE_MS);
    return () => { this.watchers.delete(watcher); };
  }

  /** Scan a folder unless its list is current and no older than `maxAgeMs`. */
  freshen(folder: string, sessionId: string, maxAgeMs: number) {
    const list = this.lists.get(folder) ?? emptyList();
    this.lists.delete(folder);
    this.lists.set(folder, list);
    while (this.lists.size > MAX_FILE_LISTS) this.lists.delete(this.lists.keys().next().value!);
    if (list.scanning) return;
    if (!list.stale && list.readAt !== undefined && this.now() - list.readAt <= maxAgeMs) return;
    void this.read(folder, list, sessionId);
  }

  /** Report a signal of the folder's contents. A new value scans it again. */
  observe(folder: string, source: string, value: string) {
    const list = this.lists.get(folder);
    if (!list) return;
    const before = list.seen.get(source);
    list.seen.set(source, value);
    if (before === undefined || before === value) return;
    list.stale = true;
    this.rescanWatched();
  }

  /** Every list may have missed changes: the connection to the backend was lost. */
  expire() {
    for (const list of this.lists.values()) list.stale = true;
    this.rescanWatched();
  }

  /**
   * Drop lists no chat uses, and lists read through a chat that has since moved
   * to another folder, whose reply may describe that one.
   */
  sync(sessions: readonly Pick<Session, "id" | "cwd" | "workspaceId">[], workspaces: readonly Pick<Workspace, "id" | "path">[]) {
    if (!this.lists.size) return;
    const byId = new Map(workspaces.map(workspace => [workspace.id, workspace]));
    const folders = new Map(sessions.map(session => [session.id, chatFolder(session, session.workspaceId ? byId.get(session.workspaceId) : undefined)]));
    const used = new Set(folders.values());
    let dropped = false;
    for (const [folder, list] of this.lists) {
      const moved = list.sessionId !== undefined && folders.has(list.sessionId) && folders.get(list.sessionId) !== folder;
      if (used.has(folder) && !moved) continue;
      if (used.has(folder)) this.lists.set(folder, emptyList(list.seen));
      else this.lists.delete(folder);
      dropped = true;
    }
    if (!dropped) return;
    this.emit();
    this.rescanWatched((folder, sessionId) => folders.get(sessionId) === folder);
  }

  private rescanWatched(wanted: (folder: string, sessionId: string) => boolean = () => true) {
    for (const { folder, sessionId } of this.watchers) if (wanted(folder, sessionId)) this.freshen(folder, sessionId, Infinity);
  }

  private async read(folder: string, list: FileList, sessionId: string) {
    list.scanning = true;
    list.sessionId = sessionId;
    do {
      list.stale = false;
      const startedAt = this.now();
      try {
        const files = await this.scan(sessionId);
        // Dropped while the scan was out: the reply is for a folder this chat left.
        if (this.lists.get(folder) !== list) return;
        list.readAt = startedAt;
        if (files.length !== list.files.length || files.some((path, index) => path !== list.files[index])) {
          list.files = files;
          this.emit();
        }
      } catch {
        if (this.lists.get(folder) !== list) return;
        // The last list stays; without a read time the next use scans again,
        // and a change reported while this scan was out scans at once.
        list.readAt = undefined;
      }
    } while (list.stale);
    list.scanning = false;
  }

  private emit() {
    for (const listener of this.listeners) listener();
  }
}

/** The files of the folder a chat works in, scanned only when its list is missing or out of date. */
export function useWorkspaceFiles(cache: WorkspaceFileCache, folder: string | undefined, sessionId: string | undefined): readonly string[] {
  useEffect(() => folder !== undefined && sessionId !== undefined ? cache.watch(folder, sessionId) : undefined, [cache, folder, sessionId]);
  return useSyncExternalStore(cache.subscribe, () => cache.files(folder));
}
