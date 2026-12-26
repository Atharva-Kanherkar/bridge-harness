// The Mac's methods this app calls, each with the reply it expects.
//
// The schemas name only the fields the app reads and let the rest through,
// so a newer Mac that adds fields still parses. methods.test.ts checks every
// name and field here against the Mac's published protocol.

import type {
  ActiveTurnInput,
  ApprovalDecision,
  AppStateDelta,
  ChatAccess,
  ChatAgent,
  ChatLaunchTarget,
  ChatModelChoice,
  ChatTools,
  ChatToolSelection,
  ContextWindowsResult,
  QuestionAction,
  ResolvedChatSettings,
  SessionEntry,
  SessionForestSnapshot,
  SessionPullRequest,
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
  endedAt: maybeText,
  account: maybeText,
  effort: maybeText,
  speed: maybeText,
  cwd: maybeText,
  contextPercent: z.number().nullish(),
  autoMode: z.boolean().nullish(),
  autoRunState: maybeText,
  incognito: z.boolean().nullish()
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
const ModelChoiceShape = z.looseObject({ harness: text, model: maybeText, account: maybeText })
const RevisionShape = z.looseObject({ application: count, project: count })
// The protocol writes the target as a union, which has no fields to hold to it.
const TargetShape = z.custom<ChatLaunchTarget>(
  (value) => typeof value === 'object' && value !== null && typeof (value as { kind?: unknown }).kind === 'string'
)
const SettingsShape = z.looseObject({
  access: z.enum(['ask', 'full']),
  activeTurnInput: z.enum(['steer', 'queue']),
  createWorktree: z.boolean(),
  effort: maybeText,
  model: ModelChoiceShape,
  projectId: maybeText,
  revision: RevisionShape,
  sources: z.record(z.string(), z.string()),
  target: TargetShape,
  workspaceId: maybeText
})
const SessionSettingsShape = z.looseObject({ revision: count, settings: SettingsShape })
const CreatedShape = z.looseObject({ session: SessionShape })
const AgentsShape = z.looseObject({
  agents: z.array(z.looseObject({ id: text, name: text, harness: text, description: maybeText }))
})

const ToolItemShape = z.looseObject({
  id: text,
  label: text,
  group: text,
  kind: text,
  seen: z.boolean(),
  state: z.enum(['on', 'off', 'fixed']),
  fixedReason: maybeText,
  tokens: z.looseObject({ value: count, source: text, at: maybeText }).nullish()
})
const ToolsShape = z.looseObject({
  harness: text,
  account: maybeText,
  choice: z.looseObject({ harness: text }).nullish(),
  items: z.array(ToolItemShape),
  selection: z.looseObject({
    applies: z.boolean(),
    harness: text,
    revision: count,
    account: maybeText,
    notAppliedReason: maybeText
  }),
  sources: z.array(z.looseObject({ kind: text, label: text, available: z.boolean(), note: maybeText, at: maybeText }))
})
const ToolsSavedShape = z.looseObject({ refusal: maybeText, revision: count.nullish() })

const ReadingShape = z.looseObject({
  percent: z.number(),
  usedTokens: z.number(),
  windowTokens: z.number(),
  observedAt: text,
  source: text,
  state: text,
  compactionOwner: z.enum(['harness', 'bridge']),
  segments: z.array(z.looseObject({ kind: text, name: text, tokens: z.number() })),
  consumers: z.array(z.looseObject({ label: text, detail: maybeText, tokens: z.number() })),
  forecast: z.looseObject({ turnsRemaining: z.number(), growthPerTurn: z.number(), samples: count }).nullish(),
  autoCompactTokens: z.number().nullish()
})
const WindowShape = z.looseObject({
  sessionId: text,
  harness: text,
  kind: text,
  label: text,
  model: maybeText,
  role: z.enum(['chat', 'orchestrator', 'worker']),
  depth: count,
  status: text,
  unavailableReason: maybeText,
  current: ReadingShape.nullish()
})
const WindowsShape = z.looseObject({ sessionId: text, windows: z.array(WindowShape), earlier: z.array(z.unknown()) })

const PullRequestShape = z.looseObject({
  number: count,
  title: text,
  url: text,
  state: z.enum(['open', 'closed', 'merged']),
  isDraft: z.boolean(),
  stale: z.boolean(),
  headBranch: text,
  headSha: text,
  attachedAt: text,
  attribution: text,
  checks: z.looseObject({
    cancelled: count,
    failed: count,
    inProgress: count,
    passed: count,
    queued: count,
    skipped: count,
    total: count
  }),
  checkDetails: z.array(z.unknown()),
  mergeability: maybeText,
  error: maybeText,
  fetchedAt: maybeText
})
const PullRequestsShape = z.looseObject({ pullRequests: z.array(PullRequestShape) })
const BranchesShape = z.looseObject({ branches: z.array(text), current: maybeText })

const SpeedTierShape = z.looseObject({ id: text, label: text, description: maybeText })
const ModelShape = z.looseObject({
  id: text,
  label: text,
  available: z.boolean().optional(),
  compatible: z.boolean().optional(),
  tier: text,
  defaultForTier: z.boolean(),
  speedTiers: z.array(SpeedTierShape).optional(),
  supportedEffortLevels: z.array(text).optional()
})
const AdapterShape = z.looseObject({
  id: text,
  label: text,
  available: z.boolean(),
  unavailableReason: maybeText,
  capabilities: z.array(text),
  defaultModel: maybeText,
  models: z.array(ModelShape)
})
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
    params: ['workspaceId', 'overrides', 'expectedRevision', 'autoMode', 'toolSelection'],
    reply: CreatedShape
  },
  sessionSettings: { method: 'sessions/get_chat_settings', params: ['sessionId'], reply: SessionSettingsShape },
  chatAgents: { method: 'sessions/list_chat_agents', params: [], reply: AgentsShape },
  updateChatModel: {
    method: 'sessions/update_chat_model',
    params: ['sessionId', 'harness', 'model', 'effort', 'speed', 'account'],
    reply: anything
  },
  updateChatOptions: {
    method: 'sessions/update_chat_options',
    params: ['sessionId', 'expectedRevision', 'access', 'activeTurnInput'],
    reply: SessionSettingsShape
  },
  chatTools: { method: 'sessions/get_chat_tools', params: ['sessionId', 'draft'], reply: ToolsShape },
  updateChatTools: {
    method: 'sessions/update_chat_tools',
    params: ['sessionId', 'expectedRevision', 'selection'],
    reply: ToolsSavedShape
  },
  contextWindows: { method: 'sessions/get_context_windows', params: ['sessionId'], reply: WindowsShape },
  pullRequests: { method: 'github/github_session_prs', params: ['sessionId', 'refresh'], reply: PullRequestsShape },
  branches: { method: 'workspaces/list_workspace_branches', params: ['workspaceId'], reply: BranchesShape },
  checkoutBranch: { method: 'workspaces/checkout_workspace_branch', params: ['workspaceId', 'branch'], reply: anything },
  health: { method: 'health/health', params: [], reply: HealthShape },
  refreshModels: { method: 'health/refresh_model_catalogs', params: [], reply: HealthShape }
} as const satisfies Record<string, { method: string; params: readonly string[]; reply: z.ZodType }>

export type Adapter = z.infer<typeof AdapterShape>
export type Health = z.infer<typeof HealthShape>
export type ChatSettings = ResolvedChatSettings
export type SessionSettings = { revision: number; settings: ResolvedChatSettings }
export type Branches = z.infer<typeof BranchesShape>
export type ToolsSaved = z.infer<typeof ToolsSavedShape>

/** What the person picked for a new chat. Absent is the Mac's own default. */
export type NewChatChoice = {
  model: ChatModelChoice | null
  /** Null is the provider's own default. */
  effort?: string | null
  access?: ChatAccess
  activeTurnInput?: ActiveTurnInput
  createWorktree?: boolean
  target?: ChatLaunchTarget
  autoMode?: boolean
  toolSelection?: ChatToolSelection | null
}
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

  async chatSettings(workspaceId: string | null, choice: NewChatChoice): Promise<ChatSettings> {
    const resolved = await this.call('chatSettings', { workspaceId: workspaceId ?? undefined, overrides: overridesFor(workspaceId, choice) })
    return resolved as unknown as ChatSettings
  }

  /** A chat with the Mac's own defaults, and what the person picked over them. */
  async createChat(workspaceId: string | null, choice: NewChatChoice): Promise<Session> {
    const settings = await this.chatSettings(workspaceId, choice)
    const created = await this.call('createChat', {
      workspaceId: workspaceId ?? undefined,
      overrides: overridesFor(workspaceId, choice),
      expectedRevision: settings.revision,
      autoMode: choice.autoMode || undefined,
      toolSelection: choice.toolSelection ?? undefined
    })
    return created.session as unknown as Session
  }

  async sessionSettings(sessionId: string): Promise<SessionSettings> {
    return (await this.call('sessionSettings', { sessionId })) as unknown as SessionSettings
  }

  async chatAgents(): Promise<ChatAgent[]> {
    return (await this.call('chatAgents')).agents as ChatAgent[]
  }

  /** Effort, speed and account left out keep what the chat has. */
  async updateChatModel(
    sessionId: string,
    change: { harness: string; model: string | null; effort?: string; speed?: string; account?: string | null }
  ): Promise<void> {
    await this.call('updateChatModel', { sessionId, ...change, model: change.model ?? undefined })
  }

  async updateChatOptions(
    sessionId: string,
    expectedRevision: number,
    options: { access: ChatAccess; activeTurnInput: ActiveTurnInput }
  ): Promise<SessionSettings> {
    return (await this.call('updateChatOptions', { sessionId, expectedRevision, ...options })) as unknown as SessionSettings
  }

  async chatTools(
    target: { sessionId: string } | { draft: { harness: string; account?: string | null; workspaceId?: string | null } }
  ): Promise<ChatTools> {
    return (await this.call('chatTools', target)) as unknown as ChatTools
  }

  updateChatTools(sessionId: string, expectedRevision: number, selection: ChatToolSelection): Promise<ToolsSaved> {
    return this.call('updateChatTools', { sessionId, expectedRevision, selection })
  }

  async contextWindows(sessionId: string): Promise<ContextWindowsResult> {
    return (await this.call('contextWindows', { sessionId })) as unknown as ContextWindowsResult
  }

  async pullRequests(sessionId: string, refresh = false): Promise<SessionPullRequest[]> {
    const reply = await this.call('pullRequests', { sessionId, refresh: refresh || undefined })
    return reply.pullRequests as unknown as SessionPullRequest[]
  }

  branches(workspaceId: string): Promise<Branches> {
    return this.call('branches', { workspaceId })
  }

  async checkoutBranch(workspaceId: string, branch: string): Promise<void> {
    await this.call('checkoutBranch', { workspaceId, branch })
  }

  refreshModels(): Promise<Health> {
    return this.call('refreshModels')
  }
}

/** A chat with no project is a direct one in place, as on the Mac. A picked
 *  model starts at the provider's own effort unless an effort was picked too. */
function overridesFor(workspaceId: string | null, choice: NewChatChoice): Record<string, unknown> {
  const effort = choice.effort !== undefined ? choice.effort : choice.model ? null : undefined
  return compact({
    target: choice.target ?? { kind: 'direct' },
    createWorktree: workspaceId === null ? false : choice.createWorktree,
    model: choice.model ?? undefined,
    effort: effort === undefined ? undefined : { value: effort },
    access: choice.access,
    activeTurnInput: choice.activeTurnInput
  })
}
