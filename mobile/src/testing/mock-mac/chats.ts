// A Mac with projects and chats in it, for `MockMac`'s `handle`: stored
// entries, a turn that streams, a permission that waits, and chats that can
// be made and answered. It follows the wire shapes, not the Mac's logic.

import { isLocalSlashCommand, type AgentEvent, type BridgeState, type Session, type SessionEntry } from '@bridge/shared'
import { MacRefusal, type MockMac } from './mac'

type Json = Record<string, unknown>
type BridgeEvent = BridgeState['events'][number]

export type MockChat = {
  session: Session
  entries: SessionEntry[]
  options: { revision: number; access: 'ask' | 'full'; activeTurnInput: 'steer' | 'queue' }
  tools: { revision: number; selection: Json | null }
  pullRequests: Json[]
  /** Set for a worker: what its forest's runtime record says. */
  worker?: { resultStatus: string; lifecycleState: string }
  archivedAt?: string
  /** Other branch tips, by entry id; the head is the last entry unless `head` names one. */
  leaves?: string[]
  head?: string
  /** What memory the chat started with. */
  recalled?: { recordId: string; body: string; kind: string; reason: string }[]
}

/** The checkout every mock chat works in: what Changes and the Git actions read. */
export type MockGit = {
  branch: string
  head: string
  /** Uncommitted rows, as `workspace_source_control` lists them. */
  entries: Json[]
  /** Committed on the branch since it left main. */
  committed: Json[]
  diffs: Record<string, string>
  pushed: boolean
  /** GitHub actions the phone prepared, in order. */
  acted: Json[]
}

export function mockPullRequest(fields: Json = {}): Json {
  return {
    number: 7,
    title: 'Speed up CI',
    url: 'https://github.com/acme/app/pull/7',
    state: 'open',
    isDraft: false,
    stale: false,
    headBranch: 'feat/phone',
    headSha: 'abc1234def',
    attachedAt: '2026-12-01T10:00:00Z',
    attribution: 'opened',
    checks: { cancelled: 0, failed: 1, inProgress: 0, passed: 2, queued: 0, skipped: 0, total: 3 },
    checkDetails: [
      { name: 'lint', workflow: 'CI', status: 'completed', conclusion: 'success', logUrl: 'https://github.com/acme/app/runs/1' },
      { name: 'test', workflow: 'CI', status: 'completed', conclusion: 'failure', logUrl: 'https://github.com/acme/app/runs/2' },
      { name: 'build', workflow: 'CI', status: 'completed', conclusion: 'success', logUrl: 'https://github.com/acme/app/runs/3' }
    ],
    mergeability: 'mergeable',
    error: null,
    fetchedAt: '2026-12-01T10:05:00Z',
    ...fields
  }
}

const PATCH = 'diff --git a/src/app.ts b/src/app.ts\n--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1,2 +1,2 @@\n-const speed = 1\n+const speed = 2\n export { speed }\n'

export type MockTrail = { id: string; title: string; stage: number; sessionIds: string[]; workspaceId: string | null }
export type MockLearning = { runId: string; sessionId: string; polls: number }

const TOOLS = [
  { id: 'github', label: 'GitHub', group: 'Connectors', kind: 'server', seen: true, state: 'on' },
  { id: 'linear', label: 'Linear', group: 'Connectors', kind: 'server', seen: true, state: 'on' },
  { id: 'review', label: 'review', group: 'Skills', kind: 'skill', seen: true, state: 'on' }
]

export type MockChatsOptions = {
  now?: () => number
  /** Ms between the pieces of a streamed reply. */
  paceMs?: number
}

const COMMANDS = [
  { name: 'compact', description: 'Summarise the chat so far to free context', harness: 'claude', kind: 'builtin' },
  { name: 'review', description: 'Review the current change', harness: 'claude', kind: 'skill' },
  { name: 'init', description: 'Write an AGENTS.md for this folder', harness: 'codex', kind: 'builtin' }
]

// Terminal screens of the agent's own app. The Mac answers them with a notice.
const TERMINAL_ONLY = /^\/(context|config|doctor)(\s|$)/

const FILES = ['README.md', 'package.json', 'src/App.tsx', 'src/api.ts', 'src/components/ComposerPill.tsx', 'docs/web-client.md']

const PROJECT = { id: 'p1', name: 'bridge-harness', path: '/Users/me/bridge-harness', createdAt: '2026-01-01T00:00:00Z' }
const SITE = { id: 'p2', name: 'landing-site', path: '/Users/me/landing-site', createdAt: '2026-01-02T00:00:00Z' }

function workspace(id: string, project: typeof PROJECT): Json {
  return {
    id,
    projectId: project.id,
    title: project.name,
    path: project.path,
    branch: 'main',
    status: 'idle',
    additions: 0,
    deletions: 0,
    dirtyFiles: 0,
    createdAt: project.createdAt
  }
}

const MODELS = [
  {
    id: 'claude',
    label: 'Claude',
    available: true,
    capabilities: ['messages'],
    defaultModel: 'claude-opus-5-5',
    models: [
      {
        id: 'claude-opus-5-5',
        label: 'Opus 5.5',
        tier: 'frontier',
        defaultForTier: true,
        supportedEffortLevels: ['low', 'medium', 'high', 'max'],
        speedTiers: [{ id: 'fast', label: 'Fast', description: 'Faster output at a higher price' }]
      },
      { id: 'claude-sonnet-5-5', label: 'Sonnet 5.5', tier: 'balanced', defaultForTier: true }
    ]
  },
  {
    id: 'codex',
    label: 'Codex',
    available: true,
    capabilities: ['messages'],
    models: [{ id: 'gpt-5.6', label: 'GPT-5.6', tier: 'frontier', defaultForTier: true, supportedEffortLevels: ['low', 'medium', 'high'] }]
  },
  { id: 'opencode', label: 'OpenCode', available: false, capabilities: ['messages'], models: [] }
]

export class MockChats {
  readonly chats = new Map<string, MockChat>()
  readonly submitted: { sessionId: string; text: string; attachments: number; activeTurnInput?: string }[] = []
  readonly uploads: { name: string; bytes: number }[] = []
  /** The Mac's own event log, which the composer reads queued follow-ups from. */
  private readonly log: BridgeEvent[] = []
  private readonly queued = new Map<string, { id: string; text: string }[]>()
  readonly answered: Json[] = []
  pinned: string[] = []
  readonly trails: MockTrail[] = []
  readonly learnings = new Map<string, MockLearning>()
  private readonly removed = new Set<string>()
  readonly reviewed: { approve: string[]; reject: string[] }[] = []
  readonly deletedMemories: string[] = []
  learningRun: Json | null = null
  readonly git: MockGit = {
    branch: 'feat/phone',
    head: 'abc1234def',
    entries: [{ path: 'src/app.ts', area: 'unstaged', status: 'modified', additions: 1, deletions: 1, binary: false }],
    committed: [{ path: 'README.md', area: 'committed', status: 'modified', additions: 3, deletions: 0, binary: false }],
    diffs: { 'src/app.ts': PATCH, 'README.md': 'diff --git a/README.md b/README.md\n@@ -1 +1,4 @@\n # App\n+\n+Fast now.\n+\n' },
    pushed: false,
    acted: []
  }
  private mac: MockMac | null = null
  private revision = 1
  private nextId = 1
  private readonly timers = new Set<ReturnType<typeof setTimeout>>()

  constructor(private readonly options: MockChatsOptions = {}) {}

  attach(mac: MockMac): void {
    this.mac = mac
  }

  stop(): void {
    for (const timer of this.timers) {
      clearTimeout(timer)
    }
    this.timers.clear()
  }

  chat(id: string): MockChat {
    const chat = this.chats.get(id)
    if (!chat) {
      throw new MacRefusal('The session does not exist')
    }
    return chat
  }

  addChat(fields: Partial<Session> & { id: string }): MockChat {
    const session = {
      label: 'New chat',
      title: null,
      harness: 'claude',
      model: 'claude-opus-5-5',
      kind: 'chat',
      status: 'idle',
      workspaceId: 'w1',
      parentSessionId: null,
      activeTurnId: null,
      startedAt: this.stamp(),
      endedAt: null,
      metricSource: 'provider',
      continuationFidelity: 'native',
      restorationMode: 'native',
      ...fields
    } as Session
    const chat: MockChat = {
      session,
      entries: [],
      options: { revision: 1, access: 'ask', activeTurnInput: 'steer' },
      tools: { revision: 0, selection: null },
      pullRequests: []
    }
    this.chats.set(session.id, chat)
    return chat
  }

  /** Store an entry at the chat's end, as the Mac does once an event is durable. */
  addEntry(sessionId: string, kind: string, payload: Json, sequence = this.nextSequence(sessionId)): SessionEntry {
    const chat = this.chat(sessionId)
    const entry: SessionEntry = {
      id: `${sessionId}-e${sequence}`,
      sessionId,
      parentEntryId: chat.entries.at(-1)?.id ?? null,
      sequence,
      kind,
      payload,
      contextVisibility: 'visible',
      semanticSchemaVersion: 1,
      createdAt: this.stamp()
    }
    chat.entries.push(entry)
    return entry
  }

  /** A durable event: stored, and told to every phone. */
  emit(sessionId: string, kind: string, fields: Partial<AgentEvent>): AgentEvent {
    const sequence = this.nextSequence(sessionId)
    const event = this.event(sessionId, kind, { ...fields, id: sequence, sequence })
    // The Mac files a finished message under its role.
    const stored = kind === 'message.completed' ? `${fields.role ?? 'assistant'}.message` : kind
    this.addEntry(sessionId, stored, { ...fields }, sequence)
    this.mac?.notify('agent-event', event)
    return event
  }

  /** A live-only piece of a message. */
  stream(sessionId: string, kind: string, fields: Partial<AgentEvent>): void {
    this.mac?.notify('agent-event', this.event(sessionId, kind, { ...fields, id: 0, sequence: 0 }))
  }

  change(sessionId: string, fields: Partial<Session>): void {
    Object.assign(this.chat(sessionId).session, fields)
    this.changed()
  }

  changed(): void {
    this.revision += 1
    this.mac?.notify('state-changed', {})
  }

  handle = (method: string, params: unknown): unknown => {
    const input = (params ?? {}) as Json
    const sessionId = String(input['sessionId'] ?? '')
    switch (method) {
      case 'health/health':
        return { ok: true, version: '0.0.0-mock', adapters: MODELS }
      case 'state/get_app_state_delta':
        return this.delta(input['since'])
      case 'sessions/get_session_forest_digest': {
        const { entries, worker, leaves, head } = this.chat(sessionId)
        const history = `${entries.length}:${head ?? ''}:${entries.at(-1)?.id ?? ''}:${JSON.stringify(entries.at(-1)?.payload ?? null)}`
        return { digest: `${history}:${JSON.stringify(worker ?? null)}:${(leaves ?? []).join(',')}`, historyDigest: history }
      }
      case 'sessions/get_session_history': {
        const { entries, head } = this.chat(sessionId)
        const activeEntryId = head ?? entries.at(-1)?.id ?? null
        const cursor = input['cursor'] === undefined ? null : String(input['cursor'])
        if (cursor !== null && !cursor.startsWith(HISTORY_CURSOR)) {
          throw new MacRefusal('history cursor is not one this daemon issued')
        }
        const path = branchTo(entries, cursor === null ? activeEntryId : cursor.slice(HISTORY_CURSOR.length))
        const before = cursor === null ? path : path.slice(0, -1)
        const maxEntries = Number(input['maxEntries'] ?? 300)
        const maxBytes = Number(input['maxBytes'] ?? 2 * 1024 * 1024)
        // Newest first, as the Mac walks: the page ends at either limit, and always holds one entry.
        let start = before.length
        let bytes = 0
        while (start > 0 && before.length - start < maxEntries) {
          const size = JSON.stringify(before[start - 1]?.payload ?? null).length
          if (start < before.length && bytes + size > maxBytes) {
            break
          }
          bytes += size
          start -= 1
        }
        const page = before.slice(start)
        return {
          sessionId,
          head: { sessionId, activeEntryId },
          revision: String(entries.length),
          entries: page,
          ...(start > 0 && page[0] ? { olderCursor: `${HISTORY_CURSOR}${page[0].id}` } : {}),
          trimmedPayloads: 0
        }
      }
      case 'sessions/get_session_forest': {
        const { entries, worker, leaves, head } = this.chat(sessionId)
        const activeEntryId = head ?? entries.at(-1)?.id ?? null
        // As the Mac does: only the branch the head ends, newest last.
        const shown = branchTo(entries, activeEntryId).slice(-Number(input['limit'] ?? 1500))
        const tips = [...new Set([...(leaves ?? []), entries.at(-1)?.id].filter((id): id is string => !!id))]
        return {
          sessionId,
          entries: shown,
          head: { sessionId, activeEntryId },
          leaves: tips.map((id) => entries.find((entry) => entry.id === id)).filter(Boolean),
          workerRuntimes: worker ? [{ sessionId, ...worker }] : []
        }
      }
      case 'sessions/get_earlier_entries': {
        // The walk follows the anchor's own parents, so a sibling branch never slips in.
        const path = branchTo(this.chat(sessionId).entries, String(input['beforeEntryId']))
        const before = path.length - 1
        const start = Math.max(0, before - Number(input['limit'] ?? 400))
        return { entries: path.slice(start, Math.max(0, before)), hasMore: start > 0, trimmedPayloads: 0 }
      }
      case 'sessions/submit_input':
        return this.submit(
          sessionId,
          String(input['text'] ?? ''),
          (input['attachments'] as Json[] | undefined) ?? [],
          input['activeTurnInput'] as string | undefined
        )
      case 'sessions/deliver_queued_input':
        return { disposition: this.deliverQueued(sessionId) ? 'delivered' : 'nothingQueued' }
      case 'slash/list_slash_commands':
        return COMMANDS
      case 'slash/resolve_slash_command': {
        const name = /^\/(\S+)/.exec(String(input['text'] ?? ''))?.[1]
        const found = COMMANDS.find((command) => command.name === name)
        const { session } = this.chat(sessionId)
        return found ? { ...found, switchHarness: found.harness !== session.harness } : null
      }
      case 'workspaces/list_workspace_files':
        return FILES
      case 'sessions/run_shell_command':
        return { itemId: this.runShell(sessionId, String(input['command'] ?? '')) }
      case 'sessions/stop_shell_command':
        this.stopShell(sessionId, String(input['itemId'] ?? ''))
        return null
      case 'sessions/save_chat_upload': {
        const name = String(input['name'] ?? 'file')
        this.uploads.push({ name, bytes: Math.floor((String(input['data'] ?? '').length * 3) / 4) })
        return { path: `/Users/me/Library/Application Support/dev.bridge.deck/uploads/${sessionId}/${name}` }
      }
      case 'models/get_suggestion_settings':
        return { configured: true, settings: { enabled: true, model: 'claude-haiku-5-5', provider: 'claude' } }
      case 'models/suggest_completion':
        return { suggestion: suggestionFor(String(input['text'] ?? '')), usedFallback: false, fallbackReason: null }
      case 'voice/voice_config_get':
        return { provider: 'local' }
      case 'voice/voice_capabilities':
        return { providers: [{ provider: 'local', state: 'ready', unavailableReason: null }] }
      case 'voice/voice_start':
        return this.voiceStart(input)
      case 'voice/voice_append':
        return null
      case 'voice/voice_stop':
        this.voiceStop(String(input['voiceSessionId'] ?? ''))
        return null
      case 'voice/voice_cancel':
        this.voices.delete(String(input['voiceSessionId'] ?? ''))
        return null
      case 'sessions/interrupt_turn':
        this.stop()
        this.finish(sessionId, 'turn.interrupted')
        return null
      case 'approvals/resolve_approval':
        return this.resolve(sessionId, input, input['decision'] === 'decline' ? 'declined' : 'allowed_once')
      case 'approvals/resolve_question':
        return this.resolve(sessionId, input, input['action'] === 'answer' ? 'answered' : 'declined')
      case 'sessions/resolve_chat_settings':
        return this.resolved((input['overrides'] as Json | undefined) ?? {}, (input['workspaceId'] as string | undefined) ?? null)
      case 'sessions/create_configured_chat_session': {
        const model = (input['overrides'] as Json)['model'] as { harness: string; model: string } | undefined
        const chat = this.addChat({
          id: `new-${this.nextId++}`,
          workspaceId: (input['workspaceId'] as string | undefined) ?? null,
          ...(model ? { harness: model.harness, model: model.model } : {})
        })
        this.changed()
        return { session: chat.session, configuration: {} }
      }
      case 'sessions/fork_session': {
        const parent = this.chat(sessionId)
        const at = parent.entries.findIndex((entry) => entry.id === input['entryId'])
        if (at < 0) {
          throw new MacRefusal('That message is not in this chat.')
        }
        const name = parent.session.title ?? parent.session.label
        const fork = this.addChat({
          id: `fork-${this.nextId++}`,
          workspaceId: parent.session.workspaceId ?? null,
          harness: parent.session.harness,
          model: parent.session.model ?? null,
          title: (input['title'] as string | null | undefined) ?? `Fork of ${name}`
        })
        fork.entries = parent.entries.slice(0, at + 1).map((entry) => ({ ...entry, sessionId: fork.session.id }))
        this.changed()
        return { sessionId: fork.session.id, fidelity: 'native', snapshot: {}, state: {} }
      }
      case 'sessions/get_chat_settings':
        return this.sessionSettings(sessionId)
      case 'sessions/update_chat_options': {
        const chat = this.chat(sessionId)
        if (input['expectedRevision'] !== chat.options.revision) {
          throw new MacRefusal('The chat settings changed. Try again.')
        }
        chat.options = {
          revision: chat.options.revision + 1,
          access: input['access'] as 'ask' | 'full',
          activeTurnInput: input['activeTurnInput'] as 'steer' | 'queue'
        }
        return this.sessionSettings(sessionId)
      }
      case 'sessions/update_chat_model': {
        const { session } = this.chat(sessionId)
        const fields: Partial<Session> = { harness: String(input['harness']), model: (input['model'] as string | undefined) ?? null }
        if (input['effort'] !== undefined) fields.effort = input['effort'] as string
        if (input['speed'] !== undefined) fields.speed = input['speed'] === 'standard' ? null : (input['speed'] as string)
        if (input['account'] !== undefined) fields.account = input['account'] as string | null
        if (session.harness !== fields.harness) fields.effort = null
        this.change(sessionId, fields)
        return { projects: [], workspaces: [], sessions: [], events: [] }
      }
      case 'sessions/list_chat_agents':
        return { agents: [{ id: 'reviewer', name: 'Reviewer', harness: 'claude', description: 'Reads a change and lists what is wrong' }] }
      case 'sessions/get_chat_tools':
        return this.tools(input)
      case 'sessions/update_chat_tools': {
        const chat = this.chat(sessionId)
        if (input['expectedRevision'] !== chat.tools.revision) {
          return { refusal: 'Another window changed the tools first.' }
        }
        chat.tools = { revision: chat.tools.revision + 1, selection: input['selection'] as Json }
        return { revision: chat.tools.revision }
      }
      case 'sessions/get_context_windows':
        return this.contextWindows(sessionId)
      case 'github/github_session_prs':
        return { pullRequests: this.chat(sessionId).pullRequests }
      case 'workspaces/workspace_source_control':
        return this.sourceControl()
      case 'workspaces/workspace_file_diff':
        return { patch: this.git.diffs[String(input['path'])] ?? '', truncated: false, binary: false }
      case 'workspaces/session_changes':
        return this.sessionChanges()
      case 'worktrees/session_checkout_divergence':
        return this.divergence()
      case 'workspaces/commit_session_changes':
        return this.commit(String(input['message'] ?? ''))
      case 'workspaces/prepare_push_session_branch':
        return {
          status: 'prepared',
          approvalId: 'push-1',
          branch: this.git.branch,
          remote: 'origin',
          headSha: this.git.head,
          expiresAt: this.stamp(),
          statement: `Push ${this.git.branch} to origin at ${this.git.head.slice(0, 7)}.`
        }
      case 'workspaces/push_session_branch':
        if (input['approvalId'] !== 'push-1') {
          return { status: 'refused', reason: 'approval_invalid', message: 'This push was not prepared.' }
        }
        this.git.pushed = true
        return { status: 'pushed', branch: this.git.branch, remote: 'origin', headSha: this.git.head, setUpstream: true, upToDate: false }
      case 'github/github_prepare_open_pull_request':
        if (!this.git.pushed) {
          return { status: 'refused', reason: 'branch_not_on_remote', message: 'Push the branch first.' }
        }
        return {
          status: 'prepared',
          approvalId: 'pr-1',
          base: input['base'] ?? 'main',
          draft: input['draft'] === true,
          head: this.git.branch,
          headSha: this.git.head,
          repository: 'acme/app',
          expiresAt: this.stamp(),
          statement: `Open a pull request from ${this.git.branch} into ${String(input['base'] ?? 'main')} on acme/app.`
        }
      case 'github/github_open_pull_request': {
        const pr = mockPullRequest({ number: 8, title: String(input['title']), isDraft: input['draft'] === true, url: 'https://github.com/acme/app/pull/8', checks: { cancelled: 0, failed: 0, inProgress: 0, passed: 0, queued: 0, skipped: 0, total: 0 }, checkDetails: [] })
        this.chat(sessionId).pullRequests.push(pr)
        this.mac?.notify('github/session_prs_changed', { sessionId })
        return { status: 'created', pullRequest: pr, notice: null, readBack: 'confirmed', recorded: true }
      }
      case 'github/github_attach_pr': {
        const reference = String(input['reference'])
        const number = Number(/(\d+)$/.exec(reference)?.[1])
        if (!Number.isFinite(number)) {
          return { attached: false, message: 'That is not a pull request.' }
        }
        const pr = mockPullRequest({ number, url: `https://github.com/acme/app/pull/${number}` })
        this.chat(sessionId).pullRequests.push(pr)
        return { attached: true, message: `Attached #${number}`, pullRequest: pr }
      }
      case 'github/github_pr': {
        const pr = this.pullRequest(Number(input['number']))
        return {
          files: [],
          reviewThreads: [],
          pullRequest: {
            additions: 1,
            deletions: 1,
            baseBranch: 'main',
            body: '',
            changedFiles: 1,
            comments: [],
            commits: [],
            labels: [],
            summary: {
              number: pr['number'],
              title: pr['title'],
              url: pr['url'],
              headBranch: pr['headBranch'],
              state: pr['state'],
              isDraft: pr['isDraft'],
              checks: pr['checks'],
              mergeStateStatus: 'BLOCKED',
              mergeability: 'mergeable',
              reviewDecision: 'none'
            }
          }
        }
      }
      case 'github/github_merge_config':
        return { defaultStrategy: 'squash', strategies: { merge: true, squash: true, rebase: false }, viewerCanBypass: false }
      case 'github/github_prepare_act': {
        const action = input['action'] as Json
        this.git.acted.push(action)
        return { approvalId: `act-${this.git.acted.length}`, statement: `Run ${String(action['kind'])} on #${String(action['number'])}.`, expiresAt: this.stamp() }
      }
      case 'github/github_act': {
        const action = this.git.acted[Number(String(input['approvalId']).slice(4)) - 1]
        if (!action) {
          return { executed: false, message: 'This action was not prepared.' }
        }
        const pr = this.pullRequest(Number(action['number']))
        if (action['kind'] === 'merge') {
          pr['state'] = 'merged'
        } else if (action['kind'] === 'ready') {
          pr['isDraft'] = false
        } else if (action['kind'] === 'setState') {
          pr['state'] = action['operation'] === 'close' ? 'closed' : 'open'
        }
        return { executed: true, message: 'Done' }
      }
      case 'workspaces/list_workspace_branches':
        return { branches: ['main', 'feat/phone'], current: 'main' }
      case 'workspaces/checkout_workspace_branch':
        return { projects: [], workspaces: [], sessions: [], events: [] }
      case 'sessions/get_chat_layout':
        return { order: [], pinned: [...this.pinned] }
      case 'sessions/arrange_chats':
        this.pinned = [...((input['pinned'] as string[] | undefined) ?? this.pinned)]
        this.mac?.notify('sessions/chat_layout_changed', {})
        return { order: [], pinned: [...this.pinned] }
      case 'sessions/rename_chat': {
        const title = String(input['title'] ?? '').trim()
        if (title.length > 200) {
          throw new MacRefusal('A chat name can be at most 200 characters.')
        }
        this.change(sessionId, { title: title || null })
        return null
      }
      case 'sessions/archive_chat': {
        const chat = this.chat(sessionId)
        if (chat.session.incognito) {
          this.chats.delete(sessionId)
          this.removed.add(sessionId)
        } else {
          chat.archivedAt = this.stamp()
        }
        this.pinned = this.pinned.filter((id) => id !== sessionId)
        this.changed()
        return { archived: true, bytesFreed: 0, worktreeDetail: null }
      }
      case 'sessions/list_archived_chats': {
        const query = String(input['query'] ?? '').toLowerCase()
        const chats = [...this.chats.values()]
          .filter((chat) => chat.archivedAt && (chat.session.title ?? chat.session.label).toLowerCase().includes(query))
          .map((chat) => ({
            id: chat.session.id,
            title: chat.session.title ?? chat.session.label,
            harness: chat.session.harness,
            archivedAt: chat.archivedAt,
            workspaceTitle: chat.session.workspaceId ? PROJECT.name : null
          }))
        return { chats, hasMore: false }
      }
      case 'sessions/unarchive_chat':
        delete this.chat(sessionId).archivedAt
        this.changed()
        return null
      case 'sessions/stop_session':
        this.change(sessionId, { status: 'stopped', endedAt: this.stamp(), activeTurnId: null })
        return { projects: [], workspaces: [], sessions: [], events: [] }
      case 'sessions/search_session_entries': {
        const query = String(input['query'] ?? '').toLowerCase()
        const offset = Number(input['offset'] ?? 0)
        const limit = Number(input['limit'] ?? 20)
        const hits = this.chat(sessionId)
          .entries.filter((entry) => entryText(entry).toLowerCase().includes(query))
          .map((entry) => ({ entryId: entry.id, kind: entry.kind, sequence: entry.sequence, snippet: entryText(entry), createdAt: entry.createdAt }))
        return { sessionId, query, offset, hits: hits.slice(offset, offset + limit), hasMore: hits.length > offset + limit }
      }
      case 'sessions/search_chats': {
        const query = String(input['query'] ?? '')
        const deep = input['deep'] === true
        const hits = [...this.chats.values()].flatMap((chat) => {
          const said = chat.entries.find((entry) => entryText(entry).toLowerCase().includes(query.toLowerCase()))
          const title = chat.session.title ?? chat.session.label
          if (!said && !title.toLowerCase().includes(query.toLowerCase())) {
            return []
          }
          return [
            {
              sessionId: chat.session.id,
              title,
              harness: chat.session.harness,
              why: said ? 'Said in the chat' : 'In the title',
              snippet: said ? entryText(said) : '',
              lastActiveAt: chat.session.startedAt ?? this.stamp(),
              archived: !!chat.archivedAt,
              ended: chat.session.status === 'stopped',
              workspaceTitle: chat.session.workspaceId ? PROJECT.name : null,
              workspaceId: chat.session.workspaceId ?? null,
              matchCount: 1,
              score: 1
            }
          ]
        })
        return {
          query,
          stage: deep ? 'model' : 'index',
          confident: deep || hits.length > 0,
          deepAvailable: true,
          detail: null,
          terms: query.split(/\s+/).filter(Boolean),
          hits,
          elapsedMs: 3,
          modelTokens: 0,
          toolCalls: 0
        }
      }
      case 'sessions/activate_session_entry': {
        const chat = this.chat(sessionId)
        const entryId = String(input['entryId'])
        if (!chat.entries.some((entry) => entry.id === entryId)) {
          throw new MacRefusal('That message is not in this chat.')
        }
        if (entryId === chat.entries.at(-1)?.id) {
          delete chat.head
        } else {
          chat.head = entryId
        }
        this.changed()
        return { sessionId, entries: chat.entries, head: { sessionId, activeEntryId: entryId } }
      }
      case 'sessions/create_aside_chat': {
        const source = this.chat(String(input['sourceSessionId']))
        const aside = this.addChat({
          id: `aside-${this.nextId++}`,
          workspaceId: source.session.workspaceId ?? null,
          harness: String(input['harness']),
          model: (input['model'] as string | undefined) ?? null,
          kind: 'direct'
        })
        this.changed()
        return { sessionId: aside.session.id, sourceSessionId: source.session.id, handoffStatus: 'carried', fidelity: 'native', state: {} }
      }
      case 'trails/list_trails':
        return { trails: this.trails.map((trail) => this.trailSummary(trail)) }
      case 'trails/create_trail': {
        const trail: MockTrail = {
          id: `trail-${this.nextId++}`,
          title: String(input['title']),
          stage: 0,
          sessionIds: input['sessionId'] ? [String(input['sessionId'])] : [],
          workspaceId: (input['workspaceId'] as string | null | undefined) ?? null
        }
        this.trails.push(trail)
        this.mac?.notify('trails/changed', {})
        return { trail: this.trailSummary(trail) }
      }
      case 'trails/add_trail_member': {
        const trail = this.trails.find((candidate) => candidate.id === input['trailId'])
        if (!trail) {
          throw new MacRefusal('That trail does not exist.')
        }
        trail.sessionIds.push(String((input['member'] as Json)['ref']))
        this.mac?.notify('trails/changed', {})
        return { trail: this.trailSummary(trail) }
      }
      case 'memory/learn_from_chat': {
        const runId = `learn-${this.nextId++}`
        this.learnings.set(runId, { runId, sessionId, polls: 0 })
        return this.learning(runId)
      }
      case 'memory/get_chat_learning':
        return this.learning(String(input['runId']))
      case 'memory/review_memory_records':
        this.reviewed.push({ approve: (input['approve'] as string[]) ?? [], reject: (input['reject'] as string[]) ?? [] })
        return { approved: input['approve'] ?? [], rejected: input['reject'] ?? [], refused: [], scopeKey: input['scopeKey'] }
      case 'memory/delete_memory_record':
        this.deletedMemories.push(String(input['recordId']))
        return { id: input['recordId'], body: '', status: 'deleted', scopeKey: 'account' }
      case 'memory/get_packet_audit':
        return { sessionId, selected: this.chat(sessionId).recalled ?? [], tokenEstimate: 40 }
      case 'learning/get_learning_state':
        return { latestRun: this.learningRun, activePolicyVersion: 1, canaryPolicyVersion: null, rollbackTargetVersion: null, schedule: {} }
      case 'learning/run_learning':
        this.learningRun = {
          id: `run-${this.nextId++}`,
          status: 'completed',
          promotionStatus: 'awaiting_approval',
          duplicate: false,
          report: {
            reason: 'Replay found a cheaper model for small edits',
            evidenceCount: 12,
            evidenceBoundary: 40,
            qualityBps: 9200,
            basePolicyVersion: 1,
            candidatePolicyVersion: 2,
            replayPassed: true
          }
        }
        this.mac?.notify('learning-job-changed', {})
        return this.learningRun
      case 'learning/approve_learning_run':
      case 'learning/cancel_learning_run':
        if (this.learningRun) {
          this.learningRun = { ...this.learningRun, promotionStatus: method.endsWith('approve_learning_run') ? 'promoted' : 'cancelled' }
        }
        this.mac?.notify('learning-job-changed', {})
        return this.learningRun
      case 'health/refresh_model_catalogs':
        return { ok: true, version: '0.0.0-mock', adapters: MODELS }
      default:
        return undefined
    }
  }

  private resolved(overrides: Json, workspaceId: string | null): Json {
    return {
      access: overrides['access'] ?? 'ask',
      activeTurnInput: overrides['activeTurnInput'] ?? 'steer',
      createWorktree: overrides['createWorktree'] ?? workspaceId !== null,
      effort: (overrides['effort'] as Json | undefined)?.['value'] ?? null,
      model: overrides['model'] ?? { harness: 'claude', model: 'claude-opus-5-5' },
      projectId: workspaceId ? 'p1' : null,
      revision: { application: 1, project: 1 },
      sources: { model: 'application', access: 'application' },
      target: overrides['target'] ?? { kind: 'direct' },
      workspaceId
    }
  }

  private sessionSettings(sessionId: string): Json {
    const { session, options } = this.chat(sessionId)
    return {
      revision: options.revision,
      settings: {
        ...this.resolved({ model: { harness: session.harness, model: session.model } }, session.workspaceId ?? null),
        access: options.access,
        activeTurnInput: options.activeTurnInput,
        effort: session.effort ?? null
      }
    }
  }

  private tools(input: Json): Json {
    const chat = input['sessionId'] ? this.chat(String(input['sessionId'])) : null
    const harness = chat?.session.harness ?? String((input['draft'] as Json | undefined)?.['harness'] ?? 'claude')
    const off = ((chat?.tools.selection?.['serversOff'] as string[] | undefined) ?? [])
    return {
      harness,
      choice: chat?.tools.selection ?? null,
      items: TOOLS.map((item) => ({ ...item, state: off.includes(item.id) ? 'off' : item.state })),
      selection: { applies: true, harness, revision: chat?.tools.revision ?? 0 },
      sources: [{ kind: 'claude', label: 'Claude Code', available: true }]
    }
  }

  private contextWindows(sessionId: string): Json {
    const { session } = this.chat(sessionId)
    return {
      sessionId,
      earlier: [],
      windows: [
        {
          sessionId,
          harness: session.harness,
          kind: session.kind,
          label: session.title ?? session.label,
          model: session.model,
          role: 'chat',
          depth: 0,
          status: session.status,
          current: {
            percent: 42,
            usedTokens: 84_000,
            windowTokens: 200_000,
            observedAt: this.stamp(),
            source: 'claude.context_usage',
            state: 'measured',
            compactionOwner: 'harness',
            autoCompactTokens: 186_000,
            segments: [
              { kind: 'free', name: 'Free space', tokens: 116_000 },
              { kind: 'used', name: 'Messages', tokens: 52_000 },
              { kind: 'used', name: 'Tool results', tokens: 32_000 }
            ],
            consumers: [{ label: 'Bash calls and results', tokens: 18_000, detail: null }],
            forecast: { turnsRemaining: 9, growthPerTurn: 12_000, samples: 3 }
          }
        }
      ]
    }
  }

  /** Sequences count up within a chat, with no holes. */
  private nextSequence(sessionId: string): number {
    return (this.chat(sessionId).entries.at(-1)?.sequence ?? 0) + 1
  }


  private submit(sessionId: string, text: string, attachments: Json[], activeTurnInput?: string): Json {
    const { session } = this.chat(sessionId)
    this.submitted.push({ sessionId, text, attachments: attachments.length, ...(activeTurnInput ? { activeTurnInput } : {}) })
    // The Mac answers these itself and stores no message.
    if (isLocalSlashCommand(text) || TERMINAL_ONLY.test(text)) {
      return { disposition: 'startedNewTurn', handled: true, interceptions: [] }
    }
    if (session.activeTurnId && activeTurnInput === 'queue') {
      const id = `q${this.nextId++}`
      this.queued.set(sessionId, [...(this.queued.get(sessionId) ?? []), { id, text }])
      this.record(sessionId, 'session.input.queued', id)
      return { disposition: 'queuedForPhaseBoundary', interceptions: [] }
    }
    const images = attachments.map((image) => ({
      mediaType: image['mediaType'],
      dataUri: `data:${String(image['mediaType'])};base64,${String(image['base64Data'])}`
    }))
    this.emit(sessionId, 'message.completed', { itemId: `user-${this.nextId++}`, role: 'user', text, data: { attachments: images } })
    if (session.activeTurnId) {
      return { disposition: 'steeredActiveTurn', interceptions: [] }
    }
    this.change(sessionId, { status: 'working', activeTurnId: `t${this.nextId++}`, title: session.title ?? text.slice(0, 40) })
    this.emit(sessionId, 'turn.started', {})
    this.reply(sessionId, text)
    return { disposition: 'startedNewTurn', interceptions: [] }
  }

  private reply(sessionId: string, prompt: string): void {
    if (prompt.includes('[fail]')) {
      this.later(() => {
        this.emit(sessionId, 'error', { status: 'failed', text: 'API Error: 529 Overloaded' })
        this.finish(sessionId, 'turn.completed')
      })
      return
    }
    const itemId = `m${this.nextId++}`
    const words = `Here is what I found about **${prompt.slice(0, 60)}**.\n\n- The stream arrives in pieces\n- \`agent-event\` carries each one\n\nThat is all of it.`.split(/(?<= )/)
    const step = (index: number): void => {
      if (index < words.length) {
        this.stream(sessionId, 'message.delta', { itemId, role: 'assistant', text: words[index] ?? '' })
        this.later(() => step(index + 1))
        return
      }
      this.emit(sessionId, 'message.completed', { itemId, role: 'assistant', text: words.join(''), status: 'completed' })
      this.finish(sessionId, 'turn.completed')
    }
    this.later(() => step(0))
  }

  private finish(sessionId: string, kind: string): void {
    this.emit(sessionId, kind, {})
    this.change(sessionId, { status: 'idle', activeTurnId: null })
    this.later(() => this.deliverQueued(sessionId))
  }

  /** The follow-ups that waited go as one message, the way the Mac sends them at a turn's end. */
  private deliverQueued(sessionId: string): boolean {
    const waiting = this.queued.get(sessionId) ?? []
    if (waiting.length === 0 || this.chat(sessionId).session.activeTurnId) {
      return false
    }
    this.queued.delete(sessionId)
    for (const item of waiting) {
      this.record(sessionId, 'session.input.delivered', item.id)
    }
    this.submit(sessionId, waiting.map((item) => item.text).join('\n\n'), [])
    return true
  }

  private record(sessionId: string, kind: string, body: string): void {
    this.log.push({ id: this.log.length + 1, kind, entityId: sessionId, body, source: 'mock', createdAt: this.stamp() })
    this.changed()
  }

  private readonly shells = new Map<string, ReturnType<typeof setTimeout>>()

  private runShell(sessionId: string, command: string): string {
    const itemId = `shell-${this.nextId++}`
    const data = { type: 'commandExecution', command, cwd: PROJECT.path, origin: 'person' }
    this.emit(sessionId, 'command.started', { itemId, status: 'inProgress', title: command, data: { ...data, phase: 'running' } })
    const timer = setTimeout(() => {
      this.timers.delete(timer)
      this.shells.delete(itemId)
      this.emit(sessionId, 'command.completed', {
        itemId,
        status: 'completed',
        title: command,
        data: { ...data, phase: 'completed', exitCode: 0, durationMs: 1200, output: `$ ${command}\nOn branch main\nnothing to commit, working tree clean\n` }
      })
    }, (this.options.paceMs ?? 60) * 40)
    this.timers.add(timer)
    this.shells.set(itemId, timer)
    return itemId
  }

  private stopShell(sessionId: string, itemId: string): void {
    const timer = this.shells.get(itemId)
    if (!timer) {
      throw new MacRefusal('That command already finished.')
    }
    clearTimeout(timer)
    this.timers.delete(timer)
    this.shells.delete(itemId)
    this.emit(sessionId, 'command.completed', {
      itemId,
      status: 'failed',
      data: { type: 'commandExecution', origin: 'person', phase: 'completed', stopped: true, exitCode: 130 }
    })
  }

  private readonly voices = new Map<string, { ownerKey: string; sessionId: string | null }>()

  private voiceStart(input: Json): Json {
    const voiceSessionId = `voice-${this.nextId++}`
    const ownerKey = String(input['ownerKey'] ?? '')
    const sessionId = (input['sessionId'] as string | undefined) ?? null
    this.voices.set(voiceSessionId, { ownerKey, sessionId })
    this.mac?.notify('voice-transcript', { kind: 'started', voiceSessionId, ownerKey, provider: 'local', sessionId })
    return {
      voiceSessionId,
      ownerKey,
      provider: 'local',
      sampleRate: 16000,
      channels: 1,
      encoding: 'pcm_s16_le',
      maxChunkBytes: 65536,
      maxSessionBytes: 16 * 1024 * 1024,
      sessionId
    }
  }

  private voiceStop(voiceSessionId: string): void {
    const voice = this.voices.get(voiceSessionId)
    if (!voice) {
      return
    }
    this.voices.delete(voiceSessionId)
    const base = { voiceSessionId, ownerKey: voice.ownerKey, provider: 'local', sessionId: voice.sessionId }
    this.mac?.notify('voice-transcript', { ...base, kind: 'final', text: 'Check the failing test and fix it.' })
    this.mac?.notify('voice-transcript', { ...base, kind: 'closed' })
  }

  private resolve(sessionId: string, input: Json, status: string): Json {
    const eventId = Number(input['eventId'])
    const entry = this.chat(sessionId).entries.find((candidate) => candidate.sequence === eventId)
    if (!entry) {
      throw new MacRefusal('The approval is no longer pending')
    }
    this.answered.push(input)
    const kind = entry.kind.startsWith('question.') ? 'question.resolved' : 'permission.resolved'
    this.emit(sessionId, kind, {
      status,
      data: { requestEventId: eventId, resolvedBy: 'human', ...(input['answers'] ? { submittedAnswers: input['answers'] } : {}) }
    })
    this.change(sessionId, { status: 'idle', activeTurnId: null })
    return { disposition: 'resolved', status, decision: String(input['decision'] ?? ''), interactionKind: 'permission', resolvedBy: 'human' }
  }

  private later(job: () => void): void {
    const timer = setTimeout(() => {
      this.timers.delete(timer)
      job()
    }, this.options.paceMs ?? 60)
    this.timers.add(timer)
  }

  private trailSummary(trail: MockTrail): Json {
    return {
      id: trail.id,
      title: trail.title,
      stage: trail.stage,
      memberCount: trail.sessionIds.length,
      sessionIds: [...trail.sessionIds],
      workspaceId: trail.workspaceId,
      archivedAt: null,
      createdAt: this.stamp(),
      updatedAt: this.stamp(),
      harnesses: [],
      state: 'open'
    }
  }

  /** The first read is still running; the next one has finished. */
  private learning(runId: string): Json {
    const run = this.learnings.get(runId)
    if (!run) {
      throw new MacRefusal('That reading does not exist.')
    }
    const done = run.polls++ > 0
    return {
      runId,
      sessionId: run.sessionId,
      status: done ? 'done' : 'reading',
      failure: null,
      rules: done ? [{ record: record('rule-1', 'Answer in short sentences.'), said: 'keep it short' }] : [],
      memories: done ? [record('mem-1', 'Works on Bridge, a Mac app for coding agents.')] : [],
      alreadyKnown: done ? 1 : 0,
      more: false
    }
  }

  private delta(since: unknown): Json {
    const sessions = [...this.chats.values()].filter((chat) => !chat.archivedAt).map((chat) => ({ ...chat.session }))
    const removedSessionIds = [...this.removed, ...[...this.chats.values()].filter((chat) => chat.archivedAt).map((chat) => chat.session.id)]
    const revision = String(this.revision)
    // Enough of the contract: whole without a base, every chat with one.
    return since === undefined
      ? {
          revision,
          sessions: [],
          removedSessionIds: [],
          full: { projects: [PROJECT, SITE], workspaces: [workspace('w1', PROJECT), workspace('w2', SITE)], sessions, events: [...this.log] }
        }
      : { revision, since, sessions, removedSessionIds, events: [...this.log] }
  }

  private event(sessionId: string, kind: string, fields: Partial<AgentEvent>): AgentEvent {
    return {
      protocolVersion: 1,
      sessionId,
      kind,
      itemId: null,
      role: null,
      status: null,
      title: null,
      text: null,
      data: {},
      providerMeta: {},
      createdAt: this.stamp(),
      ...fields
    } as unknown as AgentEvent
  }

  private pullRequest(number: number): Json {
    for (const chat of this.chats.values()) {
      const pr = chat.pullRequests.find((candidate) => candidate['number'] === number)
      if (pr) {
        return pr
      }
    }
    throw new MacRefusal(`No pull request #${number}`)
  }

  private sourceControl(): Json {
    const { branch, head, entries, committed } = this.git
    return {
      repositoryState: 'ready',
      branch,
      head,
      upstream: this.git.pushed ? `origin/${branch}` : null,
      entries,
      entriesTruncated: false,
      ignored: [],
      ignoredTruncated: false,
      compare: { baseRef: 'origin/main', mergeBase: '0000000', ahead: committed.length ? 1 : 0, behind: 0, entries: committed, entriesTruncated: false }
    }
  }

  private sessionChanges(): Json {
    const files = this.git.entries.map((entry) => ({
      path: entry['path'],
      previousPath: null,
      changeKind: entry['status'] === 'added' ? 'added' : 'modified',
      additions: entry['additions'] ?? 0,
      deletions: entry['deletions'] ?? 0,
      binary: false,
      importance: 'normal',
      labels: [],
      lowSignal: false,
      patch: this.git.diffs[String(entry['path'])] ?? '',
      patchTruncated: false
    }))
    return {
      available: true,
      since: '2026-12-01T09:00:00Z',
      turns: 2,
      additions: 1,
      deletions: 1,
      changes: { files, filesTruncated: false, repositoryState: 'ready', baseCommit: '0000000' }
    }
  }

  private divergence(): Json {
    const { branch, head, pushed, entries } = this.git
    return {
      branch,
      head,
      baseRef: pushed ? `refs/remotes/origin/${branch}` : 'refs/remotes/origin/main',
      baseCommit: pushed ? head : '0000000',
      ahead: pushed ? 0 : 1,
      behind: 0,
      dirty: entries.length > 0,
      dirtyFiles: entries.length,
      fetchAttempted: false,
      fetched: false,
      unavailableReason: null
    }
  }

  private commit(message: string): Json {
    if (message.includes('refuse')) {
      return { status: 'refused', reason: 'hook_failed', message: 'The pre-commit hook failed.', hookOutput: 'lint: 1 error' }
    }
    const files = this.git.entries.length
    this.git.committed.push(...this.git.entries.map((entry) => ({ ...entry, area: 'committed' })))
    this.git.entries = []
    this.git.head = 'fed4321cba'
    this.git.pushed = false
    return { status: 'committed', branch: this.git.branch, sha: this.git.head, filesChanged: files, insertions: 1, deletions: 1 }
  }

  private stamp(): string {
    return new Date(this.options.now?.() ?? Date.now()).toISOString()
  }
}

/** A short, plausible next few words, so the typeahead has something to show. */
function suggestionFor(text: string): string {
  const words = text.trimEnd()
  if (!words) {
    return ''
  }
  return /\btests?$/i.test(words) ? ' and update the snapshot' : words.endsWith('.') ? ' Then run the checks.' : ' and run the checks'
}

/** The words of a stored entry, for search. */
function entryText(entry: SessionEntry): string {
  const text = (entry.payload as Json)['text']
  return typeof text === 'string' ? text : ''
}

/** The entries from the root to `tip`, oldest first; none when the tip is not stored. */
const HISTORY_CURSOR = 'h1:'

function branchTo(entries: readonly SessionEntry[], tip: string | null): SessionEntry[] {
  const byId = new Map(entries.map((entry) => [entry.id, entry]))
  const path: SessionEntry[] = []
  for (let entry = tip ? byId.get(tip) : undefined; entry; entry = entry.parentEntryId ? byId.get(entry.parentEntryId) : undefined) {
    path.push(entry)
  }
  return path.reverse()
}

/** A record a reading proposes. */
function record(id: string, body: string): Json {
  return { id, body, status: 'proposed', scopeKey: 'account', kind: 'preference' }
}
