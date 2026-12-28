// The Mac's methods this app calls, each with the reply it expects.
//
// The schemas name only the fields the app reads and let the rest through,
// so a newer Mac that adds fields still parses. methods.test.ts checks every
// name and field here against the Mac's published protocol.

import type {
  ApprovalDecision,
  AppStateDelta,
  ChatModelChoice,
  QuestionAction,
  SessionEntry,
  SessionForestSnapshot,
  Session,
  TurnImage
} from '@bridge/shared'
import * as z from 'zod'

const text = z.string()
const maybeText = z.string().nullish()
const count = z.number().int()

const ProjectShape = z.looseObject({ id: text, name: text, path: text })
const WorkspaceShape = z.looseObject({ id: text, title: text, projectId: maybeText, path: maybeText, branch: maybeText })
const SessionShape = z.looseObject({
  id: text,
  label: text,
  title: maybeText,
  harness: text,
  model: maybeText,
  kind: text,
  status: text,
  workspaceId: maybeText,
  parentSessionId: maybeText,
  activeTurnId: maybeText,
  backgroundTasks: count.nullish(),
  startedAt: maybeText,
  endedAt: maybeText
})
const BridgeStateShape = z.looseObject({
  projects: z.array(ProjectShape),
  workspaces: z.array(WorkspaceShape),
  sessions: z.array(SessionShape),
  events: z.array(z.unknown())
})
const AppStateDeltaShape = z.looseObject({
  revision: text,
  since: maybeText,
  full: BridgeStateShape.nullish(),
  projects: z.array(ProjectShape).nullish(),
  workspaces: z.array(WorkspaceShape).nullish(),
  sessions: z.array(SessionShape),
  removedSessionIds: z.array(text)
})

const EntryShape = z.looseObject({
  id: text,
  sessionId: text,
  parentEntryId: maybeText,
  sequence: count,
  kind: text,
  payload: z.record(z.string(), z.unknown()),
  createdAt: text
})
const HeadShape = z.looseObject({ sessionId: text, activeEntryId: maybeText })
const ForestShape = z.looseObject({ sessionId: text, entries: z.array(EntryShape), head: HeadShape.nullish() })
const EarlierShape = z.looseObject({ entries: z.array(EntryShape), hasMore: z.boolean() })
const DigestShape = z.looseObject({ digest: text })

const SubmitShape = z.looseObject({
  disposition: z.enum(['startedNewTurn', 'steeredActiveTurn', 'queuedForPhaseBoundary'])
})
const ResolutionShape = z.looseObject({ disposition: z.enum(['resolved', 'alreadyResolved']), status: text })
const ModelChoiceShape = z.looseObject({ harness: text, model: maybeText })
const RevisionShape = z.looseObject({ application: count, project: count })
const SettingsShape = z.looseObject({ model: ModelChoiceShape, revision: RevisionShape })
const CreatedShape = z.looseObject({ session: SessionShape })

const ModelShape = z.looseObject({
  id: text,
  label: text,
  available: z.boolean().optional(),
  compatible: z.boolean().optional()
})
const AdapterShape = z.looseObject({ id: text, label: text, available: z.boolean(), models: z.array(ModelShape) })
const HealthShape = z.looseObject({ version: text, adapters: z.array(AdapterShape).optional() })

const anything = z.unknown()

/** Method, the fields sent, and the reply. The one list methods.test.ts checks. */
export const METHODS = {
  appStateDelta: { method: 'state/get_app_state_delta', params: ['since'], reply: AppStateDeltaShape },
  forest: { method: 'sessions/get_session_forest', params: ['sessionId', 'limit'], reply: ForestShape },
  forestDigest: { method: 'sessions/get_session_forest_digest', params: ['sessionId'], reply: DigestShape },
  earlier: { method: 'sessions/get_earlier_entries', params: ['sessionId', 'beforeEntryId', 'limit'], reply: EarlierShape },
  submit: { method: 'sessions/submit_input', params: ['sessionId', 'text', 'attachments'], reply: SubmitShape },
  interrupt: { method: 'sessions/interrupt_turn', params: ['sessionId'], reply: anything },
  resolveApproval: {
    method: 'approvals/resolve_approval',
    params: ['sessionId', 'eventId', 'decision', 'optionId'],
    reply: ResolutionShape
  },
  resolveQuestion: {
    method: 'approvals/resolve_question',
    params: ['sessionId', 'eventId', 'action', 'answers'],
    reply: ResolutionShape
  },
  chatSettings: { method: 'sessions/resolve_chat_settings', params: ['workspaceId', 'overrides'], reply: SettingsShape },
  createChat: {
    method: 'sessions/create_configured_chat_session',
    params: ['workspaceId', 'overrides', 'expectedRevision'],
    reply: CreatedShape
  },
  health: { method: 'health/health', params: [], reply: HealthShape }
} as const satisfies Record<string, { method: string; params: readonly string[]; reply: z.ZodType }>

export type Adapter = z.infer<typeof AdapterShape>
export type Health = z.infer<typeof HealthShape>
export type ChatSettings = z.infer<typeof SettingsShape>
export type SubmitReply = z.infer<typeof SubmitShape>
export type Forest = Pick<SessionForestSnapshot, 'sessionId' | 'entries' | 'head'>
export type EarlierPage = { entries: SessionEntry[]; hasMore: boolean }

/** The Mac answered, with something this app cannot read. */
export class UnreadableReply extends Error {
  constructor(readonly method: string) {
    super(`${method} answered in a shape this app does not know`)
    this.name = 'UnreadableReply'
  }
}

/** What the calls need of a connection. */
export type Caller = { request: (method: string, params?: unknown) => Promise<unknown> }

/** Leaves out what is undefined: the Mac refuses fields it does not know. */
function compact(params: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(params).filter(([, value]) => value !== undefined))
}

export class MacApi {
  constructor(private readonly caller: Caller) {}

  private async call<K extends keyof typeof METHODS>(
    key: K,
    params?: Record<string, unknown>
  ): Promise<z.infer<(typeof METHODS)[K]['reply']>> {
    const { method, reply } = METHODS[key]
    const parsed = reply.safeParse(await this.caller.request(method, params && compact(params)))
    if (!parsed.success) {
      throw new UnreadableReply(method)
    }
    return parsed.data as z.infer<(typeof METHODS)[K]['reply']>
  }

  health(): Promise<Health> {
    return this.call('health')
  }

  async appStateDelta(since: string | undefined): Promise<AppStateDelta> {
    return (await this.call('appStateDelta', { since })) as unknown as AppStateDelta
  }

  async forest(sessionId: string, limit: number): Promise<Forest> {
    return (await this.call('forest', { sessionId, limit })) as unknown as Forest
  }

  async forestDigest(sessionId: string): Promise<string> {
    return (await this.call('forestDigest', { sessionId })).digest
  }

  async earlier(sessionId: string, beforeEntryId: string, limit: number): Promise<EarlierPage> {
    return (await this.call('earlier', { sessionId, beforeEntryId, limit })) as unknown as EarlierPage
  }

  submit(sessionId: string, message: string, attachments: readonly TurnImage[]): Promise<SubmitReply> {
    return this.call('submit', {
      sessionId,
      text: message,
      attachments: attachments.length ? attachments : undefined
    })
  }

  async interrupt(sessionId: string): Promise<void> {
    await this.call('interrupt', { sessionId })
  }

  async resolveApproval(
    sessionId: string,
    eventId: number,
    decision: ApprovalDecision,
    optionId: string | undefined
  ): Promise<void> {
    await this.call('resolveApproval', { sessionId, eventId, decision, optionId })
  }

  async resolveQuestion(
    sessionId: string,
    eventId: number,
    action: QuestionAction,
    answers: Record<string, string[]>
  ): Promise<void> {
    await this.call('resolveQuestion', {
      sessionId,
      eventId,
      action,
      answers: action === 'answer' ? answers : undefined
    })
  }

  chatSettings(workspaceId: string | null, model: ChatModelChoice | null): Promise<ChatSettings> {
    return this.call('chatSettings', { workspaceId: workspaceId ?? undefined, overrides: overridesFor(workspaceId, model) })
  }

  /** A chat with the Mac's own defaults, and the model if one was picked. */
  async createChat(workspaceId: string | null, model: ChatModelChoice | null): Promise<Session> {
    const settings = await this.chatSettings(workspaceId, model)
    const created = await this.call('createChat', {
      workspaceId: workspaceId ?? undefined,
      overrides: overridesFor(workspaceId, model),
      expectedRevision: settings.revision
    })
    return created.session as unknown as Session
  }
}

/** A chat with no project is a direct one, as on the Mac; nothing else is said. */
function overridesFor(workspaceId: string | null, model: ChatModelChoice | null): Record<string, unknown> {
  return compact({
    target: { kind: 'direct' },
    createWorktree: workspaceId === null ? false : undefined,
    model: model ?? undefined,
    effort: model ? { value: null } : undefined
  })
}
