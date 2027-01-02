// The Mac's chats as the phone lists them, under the desktop sidebar's rules.

import {
  DEFAULT_CHAT_VIEW,
  byRecency,
  chatRanks,
  filterChats,
  groupChats,
  type ChatView,
  chatBucket,
  chatListTime,
  chatName,
  chatTimestamp,
  checkoutLabel,
  harnessLabel,
  isHiddenSession,
  isMainCheckout,
  liveAgentSessions,
  splitPinned,
  type AppStateWindow,
  type BridgeState,
  type Session
} from '@bridge/shared'

export type ChatStatus = 'working' | 'waiting' | 'failed' | 'idle'

export type ChatRow = {
  id: string
  title: string
  agent: string
  age: string | null
  status: ChatStatus
  pinned: boolean
  incognito: boolean
}

export type ChatSection = {
  key: string
  /** The project's name, or null for chats outside any project. */
  project: string | null
  /** What the section header says: empty for the chats outside any project, and when the list is not grouped. */
  title: string
  /** The Pinned group: the chats the person pinned, in pin order, above every project. */
  pinned?: true
  chats: ChatRow[]
}

export const PINNED_SECTION = 'pinned'

/** What a person picks from when starting a chat: a project or a folder. */
export type ProjectChoice = { workspaceId: string; name: string }

function statusOf(chat: Session, live: ReturnType<typeof liveAgentSessions>): ChatStatus {
  // The status alone reads `working` for an agent that is up with nothing to
  // do; a turn in flight is what `activeTurnId` says.
  const bucket = chatBucket(chat, live)
  if (bucket === 'waiting' || bucket === 'failed') {
    return bucket
  }
  const busy = Boolean(chat.activeTurnId) || (live.get(chat.id)?.length ?? 0) > 0 || (chat.backgroundTasks ?? 0) > 0
  return busy || chat.status === 'starting' ? 'working' : 'idle'
}

/**
 * The chat list under the person's view: filtered by status and agent, then
 * grouped and sorted as in the desktop sidebar. Pinned chats leave their group
 * for the Pinned group on top, in pin order. Grouped by project, a project's
 * checkouts share one group and the project with the newest chat leads.
 */
export function chatSections(
  state: BridgeState,
  now: number,
  pinnedIds: readonly string[] = [],
  view: ChatView = DEFAULT_CHAT_VIEW,
  order: readonly string[] = []
): ChatSection[] {
  const live = liveAgentSessions(state.sessions)
  const ranks = chatRanks(order)
  const homes = new Map(
    state.workspaces.map((workspace) => {
      const project = state.projects.find((candidate) => candidate.id === workspace.projectId)
      // A plain folder has no project; it is listed under its own name, as on the Mac.
      return [workspace.id, project ?? { id: `workspace:${workspace.id}`, name: checkoutLabel(workspace).name }]
    })
  )
  const row = (chat: Session, pinned: boolean): ChatRow => ({
    id: chat.id,
    title: chatName(chat),
    agent: harnessLabel(chat.harness),
    age: chatListTime(chatTimestamp(chat), now),
    status: statusOf(chat, live),
    pinned,
    incognito: chat.incognito === true
  })
  const sorted = (chats: Session[]): Session[] => groupChats(chats, { groupBy: 'none', sortBy: view.sortBy, now, liveAgents: live, ranks })[0]?.chats ?? []
  const listed = state.sessions.filter((session) => !session.parentSessionId && !isHiddenSession(session))
  const shown = filterChats(listed, { status: view.status, agent: view.agent, liveAgents: live })
  const { pinned, rest } = splitPinned(shown, pinnedIds)
  const top: ChatSection[] = pinned.length
    ? [{ key: PINNED_SECTION, project: null, title: '', pinned: true, chats: pinned.map((chat) => row(chat, true)) }]
    : []
  if (view.groupBy !== 'project') {
    const groups = groupChats(rest, { groupBy: view.groupBy, sortBy: view.sortBy, workspaces: state.workspaces, now, liveAgents: live, ranks })
    return [
      ...top,
      ...groups.map((group) => ({ key: group.key, project: null, title: group.label, chats: group.chats.map((chat) => row(chat, false)) }))
    ]
  }
  const buckets = new Map<string, { key: string; project: string | null; chats: Session[] }>()
  for (const chat of [...rest].sort(byRecency)) {
    const home = chat.workspaceId ? homes.get(chat.workspaceId) : undefined
    const key = home?.id ?? ''
    const bucket = buckets.get(key) ?? { key, project: home?.name ?? null, chats: [] }
    bucket.chats.push(chat)
    buckets.set(key, bucket)
  }
  // A map keeps the order chats came in: the project with the newest chat first.
  const loose = buckets.get('')
  buckets.delete('')
  const projects = [...buckets.values()]
  if (view.sortBy === 'name') {
    projects.sort((a, b) => (a.project ?? '').localeCompare(b.project ?? ''))
  }
  const ordered = loose ? [...projects, loose] : projects
  return [
    ...top,
    ...ordered.map((bucket) => ({
      key: bucket.key,
      project: bucket.project,
      title: bucket.project ?? '',
      chats: sorted(bucket.chats).map((chat) => row(chat, false))
    }))
  ]
}

/** Whether the view hides some chats, so the list says so. */
export function narrowing(view: ChatView): boolean {
  return view.status !== 'all' || view.agent !== 'all'
}

/** Each project once, at its main checkout, then each plain folder. */
export function projectChoices(state: BridgeState): ProjectChoice[] {
  const projects = state.projects.flatMap((project) => {
    const own = state.workspaces.filter((workspace) => workspace.projectId === project.id)
    const home = own.find((workspace) => isMainCheckout(project, workspace)) ?? own[0]
    return home ? [{ workspaceId: home.id, name: project.name }] : []
  })
  const known = new Set(state.projects.map((project) => project.id))
  const folders = state.workspaces
    .filter((workspace) => !workspace.projectId || !known.has(workspace.projectId))
    .map((workspace) => ({ workspaceId: workspace.id, name: checkoutLabel(workspace).name }))
  return [...projects, ...folders].sort((a, b) => a.name.localeCompare(b.name))
}

/** The finished chats the chat list's window left out; 0 when it holds them all. */
export function olderChatCount(window: AppStateWindow | null): number {
  return (window?.olderSettled ?? []).reduce((sum, entry) => sum + entry.count, 0)
}
