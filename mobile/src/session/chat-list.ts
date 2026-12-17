// The Mac's chats as the phone lists them, under the desktop sidebar's rules.

import {
  byRecency,
  chatBucket,
  chatListTime,
  chatName,
  chatTimestamp,
  checkoutLabel,
  harnessLabel,
  isHiddenSession,
  isMainCheckout,
  liveAgentSessions,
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
}

export type ChatSection = {
  key: string
  /** The project's name, or null for chats outside any project. */
  project: string | null
  chats: ChatRow[]
}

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

export function chatSections(state: BridgeState, now: number): ChatSection[] {
  const live = liveAgentSessions(state.sessions)
  const homes = new Map(
    state.workspaces.map((workspace) => {
      const project = state.projects.find((candidate) => candidate.id === workspace.projectId)
      // A plain folder has no project; it is listed under its own name, as on the Mac.
      return [workspace.id, project ?? { id: `workspace:${workspace.id}`, name: checkoutLabel(workspace).name }]
    })
  )
  const sections = new Map<string, ChatSection>()
  const chats = state.sessions
    .filter((session) => !session.parentSessionId && !isHiddenSession(session))
    .toSorted(byRecency)
  for (const chat of chats) {
    const home = chat.workspaceId ? homes.get(chat.workspaceId) : undefined
    const project = home?.name ?? null
    const key = home?.id ?? ''
    const section = sections.get(key) ?? { key, project, chats: [] }
    section.chats.push({
      id: chat.id,
      title: chatName(chat),
      agent: harnessLabel(chat.harness),
      age: chatListTime(chatTimestamp(chat), now),
      status: statusOf(chat, live)
    })
    sections.set(key, section)
  }
  // A map keeps the order chats came in: the project with the newest chat first.
  const loose = sections.get('')
  sections.delete('')
  return loose ? [...sections.values(), loose] : [...sections.values()]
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
  return [...projects, ...folders].toSorted((a, b) => a.name.localeCompare(b.name))
}
