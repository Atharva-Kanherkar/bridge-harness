// The Mac's projects as the Projects screen lists them: each with its newest
// chats, the busiest project first.

import { byRecency, chatName, chatTimestamp, isHiddenSession, type AppStateWindow, type BridgeState, type Session } from '@bridge/shared'
import { projectChoices } from '../../session/chat-list'

export const CHATS_SHOWN = 5

export type ProjectEntry = {
  workspaceId: string
  name: string
  path: string | null
  branch: string | null
  chats: { id: string; title: string; harness: string; at: number | null }[]
  chatCount: number
  lastAt: number | null
}

/**
 * Each project at its main checkout, then each plain folder; chats in any of a
 * project's checkouts count, the older ones the chat list's window left out too.
 */
export function projectEntries(state: BridgeState, window: AppStateWindow | null = null): ProjectEntry[] {
  const older = new Map((window?.olderSettled ?? []).map((entry) => [entry.workspaceId ?? null, entry.count]))
  const listed = state.sessions.filter((session) => !session.parentSessionId && !isHiddenSession(session))
  return projectChoices(state)
    .map((choice) => {
      const home = state.workspaces.find((workspace) => workspace.id === choice.workspaceId)
      const projectId = home?.projectId ?? null
      const checkouts = new Set(
        state.workspaces.filter((workspace) => workspace.id === choice.workspaceId || (projectId !== null && workspace.projectId === projectId)).map((workspace) => workspace.id)
      )
      const chats = listed.filter((chat: Session) => chat.workspaceId && checkouts.has(chat.workspaceId)).sort(byRecency)
      return {
        workspaceId: choice.workspaceId,
        name: choice.name,
        path: home?.path ?? null,
        branch: home?.branch ?? null,
        chats: chats.slice(0, CHATS_SHOWN).map((chat) => ({ id: chat.id, title: chatName(chat), harness: chat.harness, at: chatTimestamp(chat) })),
        chatCount: chats.length + [...checkouts].reduce((sum, id) => sum + (older.get(id) ?? 0), 0),
        lastAt: chats[0] ? chatTimestamp(chats[0]) : null
      }
    })
    .sort((a, b) => (b.lastAt ?? -Infinity) - (a.lastAt ?? -Infinity) || a.name.localeCompare(b.name))
}

/** What a person may paste to clone: a web or SSH address of a repository, or owner/name. */
export function cloneUrl(input: string): string | null {
  const text = input.trim()
  if (/^(https?:\/\/|git@|ssh:\/\/)\S+$/.test(text)) {
    return text
  }
  if (/^[\w.-]+\/[\w.-]+$/.test(text)) {
    return `https://github.com/${text}`
  }
  return null
}
