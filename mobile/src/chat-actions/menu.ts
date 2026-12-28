// Which actions a chat offers, in the order the desktop lists them: its row
// menu in the sidebar, and its toolbar's menu once it is open.

import { canLearnFrom, type Session } from '@bridge/shared'

export type ChatAction =
  | 'search'
  | 'branches'
  | 'pin'
  | 'unpin'
  | 'rename'
  | 'share'
  | 'trail'
  | 'learn'
  | 'router'
  | 'end'
  | 'archive'
  | 'erase'

const OVER: ReadonlySet<string> = new Set(['stopped', 'completed', 'failed', 'cancelled'])

/** A session that still runs an agent, or can: what End session stops. */
export function chatLive(session: Pick<Session, 'status' | 'endedAt'>): boolean {
  return !session.endedAt && !OVER.has(session.status)
}

export type MenuPlace = {
  /** The chat is open: its own search, branches, router and End session join the menu. */
  inChat: boolean
  pinned: boolean
  /** Tips of the conversation's forest; a second one means there are branches to switch between. */
  branches: number
}

export function chatActions(session: Session, place: MenuPlace): ChatAction[] {
  const worker = Boolean(session.parentSessionId)
  const incognito = session.incognito === true
  const actions: ChatAction[] = []
  if (place.inChat) {
    actions.push('search')
    if (place.branches > 1) {
      actions.push('branches')
    }
  }
  if (worker) {
    return actions
  }
  actions.push(place.pinned ? 'unpin' : 'pin', 'rename')
  // An incognito chat stays on this Mac and is erased when it ends: nothing to share, file or learn.
  if (!incognito) {
    actions.push('share', 'trail')
  }
  if (canLearnFrom(session)) {
    actions.push('learn')
  }
  if (place.inChat && session.workspaceId) {
    actions.push('router')
  }
  if (place.inChat && chatLive(session)) {
    actions.push('end')
  }
  actions.push(incognito ? 'erase' : 'archive')
  return actions
}
