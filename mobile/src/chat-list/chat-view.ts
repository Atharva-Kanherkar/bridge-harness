// How the person filters, groups and sorts the chat list, kept on this phone
// across restarts. One view for every Mac, like the desktop's one sidebar.

import { DEFAULT_CHAT_VIEW, type ChatGroupBy, type ChatSortBy, type ChatStatusFilter, type ChatView } from '@bridge/shared'
import { useSyncExternalStore } from 'react'

export type ViewStorage = {
  getItem: (key: string) => Promise<string | null>
  setItem: (key: string, value: string) => Promise<void>
}

export const CHAT_VIEW_KEY = 'bridge.chatView'

const STATUSES: readonly ChatStatusFilter[] = ['all', 'active', 'waiting', 'failed']
/** Trails group only where the trail board is; the phone lists trails on their own screen. */
export const PHONE_GROUPINGS: readonly ChatGroupBy[] = ['project', 'date', 'agent', 'status', 'none']
const SORTS: readonly ChatSortBy[] = ['recency', 'name', 'manual']

/** A stored view, or the default for anything it does not name rightly. */
export function readView(raw: string | null): ChatView {
  try {
    const value = JSON.parse(raw ?? '{}') as Partial<Record<keyof ChatView, unknown>>
    return {
      status: STATUSES.includes(value.status as ChatStatusFilter) ? (value.status as ChatStatusFilter) : DEFAULT_CHAT_VIEW.status,
      agent: typeof value.agent === 'string' && value.agent ? value.agent : DEFAULT_CHAT_VIEW.agent,
      groupBy: PHONE_GROUPINGS.includes(value.groupBy as ChatGroupBy) ? (value.groupBy as ChatGroupBy) : DEFAULT_CHAT_VIEW.groupBy,
      sortBy: SORTS.includes(value.sortBy as ChatSortBy) ? (value.sortBy as ChatSortBy) : DEFAULT_CHAT_VIEW.sortBy
    }
  } catch {
    return DEFAULT_CHAT_VIEW
  }
}

export class ChatViewStore {
  private view: ChatView = DEFAULT_CHAT_VIEW
  private readonly listeners = new Set<() => void>()
  private loaded: Promise<void> | null = null

  constructor(private readonly storage: ViewStorage) {}

  load(): Promise<void> {
    this.loaded ??= this.storage.getItem(CHAT_VIEW_KEY).then(
      (raw) => this.set(readView(raw), false),
      () => {}
    )
    return this.loaded
  }

  get = (): ChatView => this.view

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    void this.load()
    return () => this.listeners.delete(listener)
  }

  set(view: ChatView, save = true): void {
    this.view = view
    for (const listener of this.listeners) {
      listener()
    }
    if (save) {
      void this.storage.setItem(CHAT_VIEW_KEY, JSON.stringify(view)).catch(() => {})
    }
  }
}

export function useChatView(store: ChatViewStore): [ChatView, (view: ChatView) => void] {
  const view = useSyncExternalStore(store.subscribe, store.get)
  return [view, (next) => store.set(next)]
}
