// A Mac with projects and chats in it, for `MockMac`'s `handle`: stored
// entries, a turn that streams, a permission that waits, and chats that can
// be made and answered. It follows the wire shapes, not the Mac's logic.

import type { AgentEvent, Session, SessionEntry } from '@bridge/shared'
import { MacRefusal, type MockMac } from './mac'

type Json = Record<string, unknown>

export type MockChat = {
  session: Session
  entries: SessionEntry[]
  options: { revision: number; access: 'ask' | 'full'; activeTurnInput: 'steer' | 'queue' }
  tools: { revision: number; selection: Json | null }
  pullRequests: Json[]
}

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
  readonly submitted: { sessionId: string; text: string; attachments: number }[] = []
  readonly answered: Json[] = []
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
        const { entries } = this.chat(sessionId)
        const shown = entries.slice(-Number(input['limit'] ?? 1500))
        return { sessionId, entries: shown, head: { sessionId, activeEntryId: entries.at(-1)?.id ?? null } }
      }
      case 'sessions/get_earlier_entries': {
        const { entries } = this.chat(sessionId)
        const before = entries.findIndex((entry) => entry.id === input['beforeEntryId'])
        const start = Math.max(0, before - Number(input['limit'] ?? 400))
        return { entries: entries.slice(start, before), hasMore: start > 0, trimmedPayloads: 0 }
      }
      case 'sessions/submit_input':
        return this.submit(sessionId, String(input['text'] ?? ''), (input['attachments'] as Json[] | undefined) ?? [])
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


  private submit(sessionId: string, text: string, attachments: Json[]): Json {
    const { session } = this.chat(sessionId)
    this.submitted.push({ sessionId, text, attachments: attachments.length })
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

  private delta(since: unknown): Json {
    const sessions = [...this.chats.values()].map((chat) => ({ ...chat.session }))
    const revision = String(this.revision)
    // Enough of the contract: whole without a base, every chat with one.
    return since === undefined
      ? {
          revision,
          sessions: [],
          removedSessionIds: [],
          full: { projects: [PROJECT, SITE], workspaces: [workspace('w1', PROJECT), workspace('w2', SITE)], sessions, events: [] }
        }
      : { revision, since, sessions, removedSessionIds: [] }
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
