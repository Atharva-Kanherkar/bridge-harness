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
        const { entries } = this.chat(sessionId)
        return { digest: `${entries.length}:${entries.at(-1)?.id ?? ''}:${JSON.stringify(entries.at(-1)?.payload ?? null)}` }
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
