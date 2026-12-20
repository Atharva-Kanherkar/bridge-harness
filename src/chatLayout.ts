import { useSyncExternalStore } from "react";
import { bridgeApi } from "./api";
import { arrangeLayout } from "./chatLayoutRules";
import { friendlyError } from "./errors";
import type { ArrangeChatsParams, ChatLayout } from "./protocol/generated/protocol";

export const COALESCE_MS = 250;
const EMPTY: ChatLayout = { pinned: [], order: [] };

let layout: ChatLayout = EMPTY;
const listeners = new Set<() => void>();
let started = false;
let timer: ReturnType<typeof setTimeout> | null = null;
let unlisten: (() => void) | null = null;
let requested = 0;
let applied = 0;

function notify() {
  for (const listener of [...listeners]) listener();
}

function apply(next: ChatLayout, sequence: number) {
  if (sequence < applied) return;
  applied = sequence;
  layout = next;
  notify();
}

export function loadChatLayout(): Promise<void> {
  const sequence = ++requested;
  return bridgeApi.getChatLayout().then(result => apply(result, sequence), () => undefined);
}

function scheduleLoad() {
  if (timer !== null) return;
  timer = setTimeout(() => {
    timer = null;
    void loadChatLayout();
  }, COALESCE_MS);
}

function start() {
  if (started) return;
  started = true;
  void loadChatLayout();
  void bridgeApi.onChatLayoutChanged(scheduleLoad).then(off => {
    if (!started) { off(); return; }
    unlisten = off;
  }).catch(() => undefined);
}

function subscribe(listener: () => void): () => void {
  start();
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function read(): ChatLayout {
  return layout;
}

export function useChatLayout(): ChatLayout {
  return useSyncExternalStore(subscribe, read, read);
}

export type ArrangeResult = { ok: true } | { ok: false; message: string };

export async function arrangeChats(params: ArrangeChatsParams): Promise<ArrangeResult> {
  const sequence = ++requested;
  const before = layout;
  apply(arrangeLayout(layout, params), sequence);
  try {
    apply(await bridgeApi.arrangeChats(params), sequence);
    return { ok: true };
  } catch (error) {
    apply(before, sequence);
    void loadChatLayout();
    return { ok: false, message: friendlyError(error, "Couldn't move the chat.") };
  }
}

export function resetChatLayoutStore(): void {
  layout = EMPTY;
  listeners.clear();
  started = false;
  unlisten?.();
  unlisten = null;
  if (timer !== null) clearTimeout(timer);
  timer = null;
  requested = 0;
  applied = 0;
}
