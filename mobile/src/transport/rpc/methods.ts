// The Mac's methods this app calls, each with the reply it expects.
//
// The schemas name only the fields the app reads and let the rest through,
// so a newer Mac that adds fields still parses. methods.test.ts checks every
// name and field here against the Mac's published protocol.

import type {
  ActiveTurnInput,
  BaseBranchDivergence,
  CommitSessionChangesResult,
  GithubAction,
  GithubActResult,
  GithubMergeConfigResult,
  GithubOpenPullRequestResult,
  GithubPrepareOpenPullRequestResult,
  PreparePushSessionBranchResult,
  PullRequestSummary,
  PushSessionBranchResult,
  SessionChangesResult,
  SourceControlEntry,
  WorkspaceFileDiffResult,
  WorkspaceSourceControlResult,
  ArchivedChatsResult,
  ChatLayout,
  ChatLearning,
  CreateAsideChatResult,
  LearningRun,
  LearningState,
  MemoryPacketAudit,
  SearchChatsResult,
  SearchSessionEntriesResult,
  TrailSummary,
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
  SlashCommand,
  SuggestCompletionResult,
  TurnImage,
  VoiceProviderId,
  VoiceStartResult,
  BridgeState,
  LimitRecoveryView,
  MarketplaceCatalog,
  UsageSummaryResult,
  SummaryParams,
  TrailDetail,
  UsageOverviewSnapshot,
  WorkflowTrigger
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
const WorkerRuntimeShape = z.looseObject({ sessionId: text, resultStatus: text, lifecycleState: text })
const ForestShape = z.looseObject({
  sessionId: text,
  entries: z.array(EntryShape),
  head: HeadShape.nullish(),
  leaves: z.array(EntryShape).optional(),
  workerRuntimes: z.array(WorkerRuntimeShape).optional()
})
const EarlierShape = z.looseObject({ entries: z.array(EntryShape), hasMore: z.boolean() })
const HistoryShape = z.looseObject({
  sessionId: text,
  head: HeadShape.nullish(),
  entries: z.array(EntryShape),
  olderCursor: maybeText
})
const DigestShape = z.looseObject({ digest: text, historyDigest: maybeText })

const SubmitShape = z.looseObject({
  disposition: z.enum(['startedNewTurn', 'steeredActiveTurn', 'queuedForPhaseBoundary']),
  handled: z.boolean().optional()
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
  checkDetails: z.array(z.looseObject({ name: text, workflow: text, status: text, conclusion: maybeText, logUrl: text })),
  mergeability: maybeText,
  error: maybeText,
  fetchedAt: maybeText
})
const PullRequestsShape = z.looseObject({ pullRequests: z.array(PullRequestShape) })
const EntryLineShape = z.looseObject({
  path: text,
  previousPath: maybeText,
  area: z.enum(['staged', 'unstaged', 'untracked', 'committed']),
  status: z.enum(['modified', 'added', 'deleted', 'renamed', 'copied', 'untracked', 'conflicted']),
  additions: count.nullish(),
  deletions: count.nullish(),
  binary: z.boolean()
})
const SourceControlShape = z.looseObject({
  repositoryState: text,
  branch: maybeText,
  head: maybeText,
  upstream: maybeText,
  entries: z.array(EntryLineShape),
  entriesTruncated: z.boolean(),
  ignored: z.array(text),
  compare: z
    .looseObject({ baseRef: text, mergeBase: text, ahead: count, behind: count, entries: z.array(EntryLineShape), entriesTruncated: z.boolean() })
    .nullish(),
  compareUnavailable: maybeText
})
const FileDiffShape = z.looseObject({ patch: text, truncated: z.boolean(), binary: z.boolean() })
const SessionChangesShape = z.looseObject({
  available: z.boolean(),
  unavailableReason: z.enum(['no_folder', 'not_git', 'no_turns', 'snapshot_failed']).nullish(),
  since: maybeText,
  turns: count,
  additions: count,
  deletions: count,
  changes: z
    .looseObject({
      files: z.array(
        z.looseObject({
          path: text,
          previousPath: maybeText,
          changeKind: text,
          additions: count,
          deletions: count,
          binary: z.boolean(),
          patch: text,
          patchTruncated: z.boolean()
        })
      )
    })
    .nullish()
})
const DivergenceShape = z.looseObject({
  branch: maybeText,
  head: maybeText,
  baseRef: maybeText,
  baseCommit: maybeText,
  dirtyFiles: count.nullish(),
  unavailableReason: maybeText
})
// The Mac answers a write with one of several shapes, told apart by `status`.
const StatusReplyShape = z.custom<{ status: string }>(
  (value) => typeof value === 'object' && value !== null && typeof (value as { status?: unknown }).status === 'string'
)
const AttachShape = z.looseObject({ attached: z.boolean(), message: text })
const PullRequestDetailShape = z.looseObject({
  pullRequest: z.looseObject({
    baseBranch: text,
    summary: z.looseObject({
      number: count,
      title: text,
      url: text,
      headBranch: text,
      state: z.enum(['open', 'closed', 'merged']),
      isDraft: z.boolean(),
      mergeStateStatus: text,
      mergeability: text
    })
  })
})
const MergeConfigShape = z.looseObject({
  defaultStrategy: z.enum(['merge', 'squash', 'rebase']),
  strategies: z.looseObject({ merge: z.boolean(), squash: z.boolean(), rebase: z.boolean() }),
  viewerCanBypass: z.boolean().nullish()
})
const PreparedActShape = z.looseObject({ approvalId: text, statement: text })
const ActShape = z.looseObject({ executed: z.boolean(), message: text })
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
  models: z.array(ModelShape),
  authState: z.enum(['signed_in', 'signed_out', 'unknown']).optional(),
  unavailableKind: maybeText,
  version: maybeText
})
const HealthShape = z.looseObject({ version: text, adapters: z.array(AdapterShape).optional() })

const SlashCommandShape = z.looseObject({ name: text, description: text, harness: text, kind: text })
const SlashResolveShape = z.looseObject({ name: text, harness: text, kind: text, switchHarness: z.boolean() }).nullable()
const ShellRunShape = z.looseObject({ itemId: text })
const UploadShape = z.looseObject({ path: text })
const SuggestionSettingsShape = z.looseObject({
  configured: z.boolean(),
  settings: z.looseObject({ enabled: z.boolean(), model: text, provider: text })
})
const SuggestionShape = z.looseObject({ suggestion: text, usedFallback: z.boolean(), fallbackReason: maybeText })
const QueuedShape = z.looseObject({ disposition: z.enum(['delivered', 'nothingQueued', 'afterCurrentTurn', 'other']) })
const VoiceProviderShape = z.looseObject({
  provider: z.enum(['local', 'cloud', 'codex']),
  state: z.enum(['ready', 'needsSetup', 'unsupported', 'failed']),
  unavailableReason: maybeText,
  recoveryAction: z.unknown().optional()
})
const VoiceCapabilitiesShape = z.looseObject({ providers: z.array(VoiceProviderShape) })
const VoiceConfigShape = z.looseObject({ provider: z.enum(['local', 'cloud', 'codex']) })
const VoiceStartShape = z.looseObject({
  voiceSessionId: text,
  ownerKey: text,
  provider: z.enum(['local', 'cloud', 'codex']),
  sampleRate: count,
  channels: count,
  encoding: text,
  maxChunkBytes: count,
  maxSessionBytes: count,
  sessionId: maybeText
})

const LayoutShape = z.looseObject({ order: z.array(text), pinned: z.array(text) })
const ArchiveShape = z.looseObject({ archived: z.boolean(), bytesFreed: z.number(), worktreeDetail: maybeText })
const ArchivedShape = z.looseObject({
  chats: z.array(z.looseObject({ id: text, title: text, harness: text, archivedAt: text, workspaceTitle: maybeText })),
  hasMore: z.boolean()
})
const RecallShape = z.looseObject({
  sessionId: text,
  query: text,
  hits: z.array(z.looseObject({ entryId: text, kind: text, sequence: count, snippet: text, createdAt: text })),
  hasMore: z.boolean().optional()
})
const ChatSearchShape = z.looseObject({
  query: text,
  stage: text,
  confident: z.boolean(),
  deepAvailable: z.boolean(),
  detail: maybeText,
  terms: z.array(text),
  hits: z.array(
    z.looseObject({
      sessionId: text,
      title: text,
      harness: text,
      why: text,
      snippet: text,
      lastActiveAt: text,
      archived: z.boolean(),
      ended: z.boolean(),
      workspaceTitle: maybeText
    })
  )
})
const AsideShape = z.looseObject({ sessionId: text, sourceSessionId: text, handoffStatus: text, fidelity: text })
const TrailShape = z.looseObject({ id: text, title: text, stage: count, memberCount: count, sessionIds: z.array(text), archivedAt: maybeText })
const TrailsShape = z.looseObject({ trails: z.array(TrailShape) })
const TrailReplyShape = z.looseObject({ trail: TrailShape })
const MemoryRecordShape = z.looseObject({ id: text, body: text, status: text, scopeKey: text })
const LearningShape = z.looseObject({
  runId: text,
  sessionId: text,
  status: z.enum(['reading', 'done', 'failed']),
  failure: maybeText,
  rules: z.array(z.looseObject({ record: MemoryRecordShape, said: maybeText })),
  memories: z.array(MemoryRecordShape),
  alreadyKnown: count,
  more: z.boolean()
})
const ReviewShape = z.looseObject({ refused: z.array(z.looseObject({ reason: text })) })
const AuditShape = z.looseObject({
  sessionId: text,
  selected: z.array(z.looseObject({ recordId: text, body: text, kind: text, reason: text }))
})
const LearningRunShape = z.looseObject({
  id: text,
  status: text,
  promotionStatus: text,
  duplicate: z.boolean(),
  report: z
    .looseObject({
      reason: text,
      evidenceCount: count,
      evidenceBoundary: count,
      qualityBps: count.nullable(),
      basePolicyVersion: count,
      candidatePolicyVersion: count.nullable(),
      replayPassed: z.boolean().nullable()
    })
    .nullable()
})
const LearningStateShape = z.looseObject({ latestRun: LearningRunShape.nullable(), activePolicyVersion: count })

const anything = z.unknown()

/** Where a fork works: the parent's checkout, or a new worktree and branch. */

const NoteShape = z.looseObject({
  id: text,
  title: maybeText,
  kind: text,
  preview: text,
  state: text,
  parentId: maybeText,
  updatedAt: text,
  seq: count
})
const NotesShape = z.looseObject({ notes: z.array(NoteShape), root: text })
const NotePageShape = z.looseObject({ markdown: text, seq: count, note: NoteShape, databaseId: maybeText })
const NoteEditShape = z.looseObject({ seq: count })
const UsageBucketShape = z.looseObject({
  cacheSavingsMicrousd: z.number(),
  costMicrousd: z.number(),
  costSource: text,
  day: text,
  harness: text,
  hourStart: maybeText,
  model: text,
  records: count,
  totals: z.looseObject({
    cacheReadTokens: z.number(),
    cacheWriteTokens: z.number(),
    outputTokens: z.number(),
    reasoningTokens: z.number(),
    uncachedInputTokens: z.number()
  }),
  unpricedRecords: count
})
const UsageSummaryShape = z.looseObject({ buckets: z.array(UsageBucketShape), resolution: z.enum(['day', 'hour']), timeZone: text })
const UsageMetricShape = z.looseObject({ status: text, value: z.number().nullish(), source: maybeText })
const ProviderUsageShape = z.looseObject({
  providers: z.array(
    z.looseObject({
      provider: text,
      accountLabel: maybeText,
      plan: maybeText,
      error: maybeText,
      schemaVersion: count,
      generatedAt: z.number(),
      observedAt: z.number().nullish(),
      windows: z.array(
        z.looseObject({ id: text, label: text, usedPercent: UsageMetricShape, resetsAt: z.number().nullish(), windowMinutes: count.nullish() })
      )
    })
  )
})
const RecoveryTargetShape = z.looseObject({ harness: z.string().optional(), model: maybeText })
const LimitRecoveryShape = z.looseObject({
  recovery: z
    .looseObject({
      attempts: count,
      dueAt: text,
      from: RecoveryTargetShape.nullish(),
      mode: text,
      outcome: maybeText,
      resetAt: maybeText,
      sessionId: text,
      signal: text,
      state: text,
      switchesModel: z.boolean(),
      target: RecoveryTargetShape,
      updatedAt: text
    })
    .nullish()
})
const RepoShape = z.looseObject({ nameWithOwner: text, url: text, isPrivate: z.boolean(), pushedAt: maybeText })
const ReposShape = z.looseObject({ repositories: z.array(RepoShape) })
const SidebarPullsShape = z.looseObject({ chats: z.array(z.looseObject({ sessionId: text, pullRequests: z.array(PullRequestShape) })) })
const TrailRefShape = z.looseObject({ kind: text, ref: text })
const TrailDetailShape = z.looseObject({
  trail: z.looseObject({
    summary: z.looseObject({ id: text, title: text, state: text, stage: count, needsYouReason: maybeText, memberCount: count }),
    branch: maybeText,
    members: z.array(z.looseObject({ kind: text, ref: text, addedAt: text })),
    events: z.array(z.looseObject({ id: text, at: text, title: text, detail: maybeText, tone: text, sessionId: maybeText, member: TrailRefShape })),
    open: z.array(z.looseObject({ kind: text, label: text, member: TrailRefShape }))
  })
})
const MemoryRowShape = z.looseObject({
  id: text,
  body: text,
  kind: text,
  status: text,
  scopeKey: text,
  createdAt: text,
  rationale: maybeText,
  pinned: z.boolean().optional(),
  readOnly: z.boolean().optional()
})
const MemoryPageShape = z.looseObject({ records: z.array(MemoryRowShape), nextCursor: maybeText, total: count.optional() })
const TasteRulesShape = z.looseObject({ rules: z.array(MemoryRowShape) })
const WorkflowRunShape = z.looseObject({
  id: text,
  workflowId: text,
  status: z.enum(['queued', 'waiting_quota', 'running', 'waiting_approval', 'succeeded', 'failed', 'cancelled', 'unverified', 'skipped']),
  createdAt: text,
  finishedAt: maybeText,
  summary: maybeText,
  sessionId: maybeText,
  dryRun: z.boolean()
})
// A union too, like the launch target.
const TriggerShape = z.custom<WorkflowTrigger>(
  (value) => typeof value === 'object' && value !== null && typeof (value as { kind?: unknown }).kind === 'string'
)
const WorkflowShape = z.looseObject({
  id: text,
  name: text,
  enabled: z.boolean(),
  approved: z.boolean(),
  harness: text,
  model: text,
  trigger: TriggerShape,
  lastRun: WorkflowRunShape.nullish(),
  nextRunAt: maybeText,
  readOnly: z.boolean().nullish(),
  disabledReason: maybeText,
  averageRunCostMicrousd: z.number().nullish(),
  monthlyCostEstimateMicrousd: z.number().nullish()
})
const WorkflowsShape = z.looseObject({ workflows: z.array(WorkflowShape) })
const WorkflowRunsShape = z.looseObject({ runs: z.array(WorkflowRunShape) })
const RunStartedShape = z.looseObject({ created: z.boolean(), run: WorkflowRunShape })
const LoginShape = z.looseObject({ workspaceId: text, terminalId: text })
const AttentionShape = z.looseObject({
  items: z.array(
    z.looseObject({
      id: text,
      kind: z.enum(['finished', 'failed', 'needsYou', 'escalation', 'posted', 'other']),
      severity: z.enum(['informational', 'actionable', 'other']),
      title: text,
      body: maybeText,
      sequence: count,
      sessionId: maybeText,
      createdAt: text,
      resolvedAt: maybeText,
      seenAt: maybeText
    })
  ),
  latestSequence: count
})
// The protocol publishes no schema for the catalog; these are the fields the app shows.
const MarketplaceShape = z.looseObject({
  providers: z.array(
    z.looseObject({
      provider: text,
      available: z.boolean(),
      error: maybeText,
      variants: z.array(
        z.looseObject({
          provider: text,
          pluginId: text,
          name: text,
          description: maybeText,
          category: maybeText,
          publisher: maybeText,
          installed: z.boolean(),
          enabled: z.boolean(),
          authenticationState: text,
          capabilities: z.array(text),
          appConnectorIds: z.array(text)
        })
      )
    })
  )
})

export type ForkWorktree = 'shared' | 'new'

/** Method, the fields sent, and the reply. The one list methods.test.ts checks. */
export const METHODS = {
  appStateDelta: { method: 'state/get_app_state_delta', params: ['since'], reply: AppStateDeltaShape },
  forest: { method: 'sessions/get_session_forest', params: ['sessionId', 'limit'], reply: ForestShape },
  forestDigest: { method: 'sessions/get_session_forest_digest', params: ['sessionId'], reply: DigestShape },
  history: {
    method: 'sessions/get_session_history',
    params: ['sessionId', 'cursor', 'maxEntries', 'maxBytes'],
    reply: HistoryShape
  },
  earlier: { method: 'sessions/get_earlier_entries', params: ['sessionId', 'beforeEntryId', 'limit'], reply: EarlierShape },
  submit: {
    method: 'sessions/submit_input',
    params: ['sessionId', 'text', 'attachments', 'activeTurnInput'],
    reply: SubmitShape
  },
  fork: {
    method: 'sessions/fork_session',
    params: ['sessionId', 'entryId', 'title', 'worktreePolicy'],
    reply: z.looseObject({ sessionId: text })
  },
  deliverQueued: { method: 'sessions/deliver_queued_input', params: ['sessionId'], reply: QueuedShape },
  slashCommands: { method: 'slash/list_slash_commands', params: ['sessionId'], reply: z.array(SlashCommandShape) },
  resolveSlash: { method: 'slash/resolve_slash_command', params: ['sessionId', 'text'], reply: SlashResolveShape },
  workspaceFiles: { method: 'workspaces/list_workspace_files', params: ['sessionId'], reply: z.array(text) },
  runShell: { method: 'sessions/run_shell_command', params: ['sessionId', 'command'], reply: ShellRunShape },
  stopShell: { method: 'sessions/stop_shell_command', params: ['sessionId', 'itemId'], reply: anything },
  saveUpload: { method: 'sessions/save_chat_upload', params: ['sessionId', 'name', 'data'], reply: UploadShape },
  suggestionSettings: { method: 'models/get_suggestion_settings', params: [], reply: SuggestionSettingsShape },
  suggest: { method: 'models/suggest_completion', params: ['text'], reply: SuggestionShape },
  voiceCapabilities: { method: 'voice/voice_capabilities', params: ['sessionId'], reply: VoiceCapabilitiesShape },
  voiceConfig: { method: 'voice/voice_config_get', params: [], reply: VoiceConfigShape },
  voiceStart: { method: 'voice/voice_start', params: ['ownerKey', 'sessionId', 'provider'], reply: VoiceStartShape },
  voiceAppend: {
    method: 'voice/voice_append',
    params: ['voiceSessionId', 'sequence', 'data', 'samplesPerChannel'],
    reply: anything
  },
  voiceStop: { method: 'voice/voice_stop', params: ['voiceSessionId'], reply: anything },
  voiceCancel: { method: 'voice/voice_cancel', params: ['voiceSessionId'], reply: anything },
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
    params: ['workspaceId', 'overrides', 'expectedRevision', 'autoMode', 'toolSelection', 'incognito'],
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
  sourceControl: { method: 'workspaces/workspace_source_control', params: ['workspaceId'], reply: SourceControlShape },
  fileDiff: { method: 'workspaces/workspace_file_diff', params: ['workspaceId', 'path', 'area', 'previousPath'], reply: FileDiffShape },
  sessionChanges: { method: 'workspaces/session_changes', params: ['sessionId', 'includePatches'], reply: SessionChangesShape },
  checkoutDivergence: { method: 'worktrees/session_checkout_divergence', params: ['sessionId'], reply: DivergenceShape },
  commitChanges: { method: 'workspaces/commit_session_changes', params: ['sessionId', 'message', 'paths'], reply: StatusReplyShape },
  preparePush: { method: 'workspaces/prepare_push_session_branch', params: ['sessionId'], reply: StatusReplyShape },
  push: { method: 'workspaces/push_session_branch', params: ['sessionId', 'approvalId'], reply: StatusReplyShape },
  prepareOpenPullRequest: {
    method: 'github/github_prepare_open_pull_request',
    params: ['sessionId', 'title', 'body', 'draft', 'base'],
    reply: StatusReplyShape
  },
  openPullRequest: {
    method: 'github/github_open_pull_request',
    params: ['sessionId', 'approvalId', 'title', 'body', 'draft', 'base'],
    reply: StatusReplyShape
  },
  attachPullRequest: { method: 'github/github_attach_pr', params: ['sessionId', 'reference'], reply: AttachShape },
  pullRequestDetail: { method: 'github/github_pr', params: ['workspaceId', 'number'], reply: PullRequestDetailShape },
  mergeConfig: { method: 'github/github_merge_config', params: ['workspaceId'], reply: MergeConfigShape },
  prepareGithubAct: { method: 'github/github_prepare_act', params: ['workspaceId', 'action'], reply: PreparedActShape },
  githubAct: { method: 'github/github_act', params: ['workspaceId', 'approvalId'], reply: ActShape },
  branches: { method: 'workspaces/list_workspace_branches', params: ['workspaceId'], reply: BranchesShape },
  checkoutBranch: { method: 'workspaces/checkout_workspace_branch', params: ['workspaceId', 'branch'], reply: anything },
  chatLayout: { method: 'sessions/get_chat_layout', params: [], reply: LayoutShape },
  arrangeChats: { method: 'sessions/arrange_chats', params: ['order', 'pinned'], reply: LayoutShape },
  renameChat: { method: 'sessions/rename_chat', params: ['sessionId', 'title'], reply: anything },
  archiveChat: { method: 'sessions/archive_chat', params: ['sessionId'], reply: ArchiveShape },
  archivedChats: { method: 'sessions/list_archived_chats', params: ['query', 'offset'], reply: ArchivedShape },
  unarchiveChat: { method: 'sessions/unarchive_chat', params: ['sessionId'], reply: anything },
  stopSession: { method: 'sessions/stop_session', params: ['sessionId'], reply: anything },
  searchEntries: { method: 'sessions/search_session_entries', params: ['sessionId', 'query', 'limit', 'offset'], reply: RecallShape },
  searchChats: { method: 'sessions/search_chats', params: ['query', 'deep'], reply: ChatSearchShape },
  activateEntry: { method: 'sessions/activate_session_entry', params: ['sessionId', 'entryId'], reply: anything },
  createAside: { method: 'sessions/create_aside_chat', params: ['sourceSessionId', 'harness', 'model'], reply: AsideShape },
  trails: { method: 'trails/list_trails', params: [], reply: TrailsShape },
  createTrail: { method: 'trails/create_trail', params: ['title', 'workspaceId', 'sessionId'], reply: TrailReplyShape },
  addTrailMember: { method: 'trails/add_trail_member', params: ['trailId', 'member'], reply: TrailReplyShape },
  learnFromChat: { method: 'memory/learn_from_chat', params: ['sessionId', 'restOf'], reply: LearningShape },
  chatLearning: { method: 'memory/get_chat_learning', params: ['runId'], reply: LearningShape },
  reviewMemory: { method: 'memory/review_memory_records', params: ['approve', 'reject', 'scopeKey'], reply: ReviewShape },
  deleteMemory: { method: 'memory/delete_memory_record', params: ['recordId'], reply: anything },
  packetAudit: { method: 'memory/get_packet_audit', params: ['sessionId'], reply: AuditShape },
  learningState: { method: 'learning/get_learning_state', params: ['workspaceId'], reply: anything },
  runLearning: { method: 'learning/run_learning', params: ['triggerKind', 'workspaceId'], reply: anything },
  approveLearning: { method: 'learning/approve_learning_run', params: ['runId'], reply: anything },
  cancelLearning: { method: 'learning/cancel_learning_run', params: ['runId'], reply: anything },
  listNotes: { method: 'notes/list_notes', params: ['query', 'kind'], reply: NotesShape },
  readPage: { method: 'notes/read_page', params: ['id'], reply: NotePageShape },
  createPage: { method: 'notes/create_page', params: ['title', 'content'], reply: NoteShape },
  editPage: { method: 'notes/edit_page', params: ['id', 'text', 'baseSeq'], reply: NoteEditShape },
  captureNote: { method: 'notes/capture_note', params: ['body'], reply: NoteShape },
  usageSummary: {
    method: 'usage/summary',
    params: ['includeImported', 'resolution', 'sinceDay', 'sinceTime', 'timeZone', 'untilDay', 'untilTime'],
    reply: UsageSummaryShape
  },
  providerUsage: { method: 'usage/get_provider_usage_overviews', params: [], reply: ProviderUsageShape },
  limitRecovery: { method: 'sessions/limit_recovery_status', params: ['sessionId'], reply: LimitRecoveryShape },
  resumeRecovery: { method: 'sessions/resume_limit_recovery', params: ['sessionId'], reply: LimitRecoveryShape },
  cancelRecovery: { method: 'sessions/cancel_limit_recovery', params: ['sessionId'], reply: LimitRecoveryShape },
  cloneRepo: { method: 'workspaces/clone_workspace_repo', params: ['url'], reply: BridgeStateShape },
  searchRepos: { method: 'workspaces/search_github_repos', params: ['query'], reply: ReposShape },
  sidebarPulls: { method: 'github/github_sidebar_prs', params: ['refresh'], reply: SidebarPullsShape },
  readTrail: { method: 'trails/read_trail', params: ['trailId'], reply: TrailDetailShape },
  marketplace: { method: 'marketplace/marketplace_catalog', params: [], reply: anything },
  memories: { method: 'memory/list_memory_records', params: ['scopeKey', 'status', 'cursor'], reply: MemoryPageShape },
  approveMemory: { method: 'memory/approve_memory_record', params: ['recordId'], reply: MemoryRowShape },
  rejectMemory: { method: 'memory/reject_memory_record', params: ['recordId'], reply: MemoryRowShape },
  tasteRules: { method: 'taste/list_taste_rules', params: ['status'], reply: TasteRulesShape },
  setTasteRule: { method: 'taste/set_taste_rule_state', params: ['recordId', 'state'], reply: MemoryRowShape },
  workflows: { method: 'workflows/list_workflows', params: [], reply: WorkflowsShape },
  workflowRuns: { method: 'workflows/list_workflow_runs', params: ['workflowId', 'limit'], reply: WorkflowRunsShape },
  runWorkflow: { method: 'workflows/run_workflow', params: ['workflowId', 'requestId'], reply: RunStartedShape },
  setWorkflowEnabled: { method: 'workflows/set_workflow_enabled', params: ['workflowId', 'enabled'], reply: anything },
  cancelWorkflowRun: { method: 'workflows/cancel_workflow_run', params: ['runId'], reply: anything },
  startLogin: { method: 'auth/start_provider_login', params: ['provider'], reply: LoginShape },
  cancelLogin: { method: 'auth/cancel_provider_login', params: ['provider'], reply: anything },
  writeTerminal: { method: 'terminal/write_terminal', params: ['workspaceId', 'terminalId', 'data'], reply: anything },
  attention: { method: 'attention/list_attention', params: ['afterSequence', 'limit', 'unseenOnly'], reply: AttentionShape },
  health: { method: 'health/health', params: [], reply: HealthShape },
  refreshModels: { method: 'health/refresh_model_catalogs', params: [], reply: HealthShape }
} as const satisfies Record<string, { method: string; params: readonly string[]; reply: z.ZodType }>

export type NoteRow = z.infer<typeof NoteShape>
export type NotePageReply = z.infer<typeof NotePageShape>
export type Repo = z.infer<typeof RepoShape>
export type ChatPulls = { sessionId: string; pullRequests: SessionPullRequest[] }
export type MemoryRow = z.infer<typeof MemoryRowShape>
export type MemoryPage = z.infer<typeof MemoryPageShape>
export type Workflow = z.infer<typeof WorkflowShape>
export type WorkflowRunRow = z.infer<typeof WorkflowRunShape>
export type AttentionPage = z.infer<typeof AttentionShape>
export type AttentionRow = AttentionPage['items'][number]
export type Adapter = z.infer<typeof AdapterShape>
export type Health = z.infer<typeof HealthShape>
export type ChatSettings = ResolvedChatSettings
export type SessionSettings = { revision: number; settings: ResolvedChatSettings }
export type Branches = z.infer<typeof BranchesShape>
/** A pull request as the person writes it before it opens. */
export type PullRequestDraft = { title: string; body: string; isDraft: boolean; base: string }
export type PullRequestOverview = { baseBranch: string; summary: PullRequestSummary }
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
  /** Erased when it ends, kept out of search and memory. Always a direct chat outside any project. */
  incognito?: boolean
}
export type SubmitReply = z.infer<typeof SubmitShape>
export type SlashResolution = z.infer<typeof SlashResolveShape>
export type SuggestionSettingsReply = z.infer<typeof SuggestionSettingsShape>
export type VoiceCapabilities = z.infer<typeof VoiceCapabilitiesShape>
export type WorkerRuntime = Pick<SessionForestSnapshot['workerRuntimes'][number], 'sessionId' | 'resultStatus' | 'lifecycleState'>
export type Forest = Pick<SessionForestSnapshot, 'sessionId' | 'entries' | 'head'> & {
  leaves?: SessionEntry[]
  workerRuntimes?: WorkerRuntime[]
}
export type EarlierPage = { entries: SessionEntry[]; hasMore: boolean }
/** Whole turns, oldest first. `olderCursor` asks for the page before; absent at the first message. */
export type HistoryPage = Pick<SessionForestSnapshot, 'sessionId' | 'entries' | 'head'> & { olderCursor?: string | null }
/** `history` moves only with the entries and the head; `all` also with workers and the rest of the forest. */
export type ForestDigest = { all: string; history: string | null }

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

  async forestDigest(sessionId: string): Promise<ForestDigest> {
    const reply = await this.call('forestDigest', { sessionId })
    return { all: reply.digest, history: reply.historyDigest ?? null }
  }

  async history(sessionId: string, page: { cursor?: string; maxEntries: number; maxBytes: number }): Promise<HistoryPage> {
    return (await this.call('history', { sessionId, ...page })) as unknown as HistoryPage
  }

  async earlier(sessionId: string, beforeEntryId: string, limit: number): Promise<EarlierPage> {
    return (await this.call('earlier', { sessionId, beforeEntryId, limit })) as unknown as EarlierPage
  }

  /** Left out, `activeTurnInput` makes the Mac stop a running turn and run this message next. */
  submit(
    sessionId: string,
    message: string,
    attachments: readonly TurnImage[],
    activeTurnInput?: ActiveTurnInput
  ): Promise<SubmitReply> {
    return this.call('submit', {
      sessionId,
      text: message,
      attachments: attachments.length ? attachments : undefined,
      activeTurnInput
    })
  }

  /** A new chat with this one's history up to `entryId`; the Mac never changes this one. Resolves to its id. */
  async fork(sessionId: string, entryId: string, title: string | null, worktree: ForkWorktree): Promise<string> {
    return (await this.call('fork', { sessionId, entryId, title, worktreePolicy: worktree })).sessionId
  }

  async deliverQueued(sessionId: string): Promise<void> {
    await this.call('deliverQueued', { sessionId })
  }

  async slashCommands(sessionId: string): Promise<SlashCommand[]> {
    return (await this.call('slashCommands', { sessionId })) as SlashCommand[]
  }

  resolveSlash(sessionId: string, message: string): Promise<SlashResolution> {
    return this.call('resolveSlash', { sessionId, text: message })
  }

  workspaceFiles(sessionId: string): Promise<string[]> {
    return this.call('workspaceFiles', { sessionId })
  }

  async runShell(sessionId: string, command: string): Promise<string> {
    return (await this.call('runShell', { sessionId, command })).itemId
  }

  async stopShell(sessionId: string, itemId: string): Promise<void> {
    await this.call('stopShell', { sessionId, itemId })
  }

  /** Saves a picked file in the Mac's uploads folder; the path is what the message mentions. */
  async saveUpload(sessionId: string, name: string, base64: string): Promise<string> {
    return (await this.call('saveUpload', { sessionId, name, data: base64 })).path
  }

  suggestionSettings(): Promise<SuggestionSettingsReply> {
    return this.call('suggestionSettings')
  }

  async suggest(draft: string): Promise<SuggestCompletionResult> {
    return (await this.call('suggest', { text: draft })) as SuggestCompletionResult
  }

  voiceCapabilities(sessionId: string | undefined): Promise<VoiceCapabilities> {
    return this.call('voiceCapabilities', { sessionId })
  }

  async voiceProvider(): Promise<VoiceProviderId> {
    return (await this.call('voiceConfig')).provider
  }

  async voiceStart(ownerKey: string, provider: VoiceProviderId, sessionId: string | undefined): Promise<VoiceStartResult> {
    return (await this.call('voiceStart', { ownerKey, provider, sessionId })) as unknown as VoiceStartResult
  }

  async voiceAppend(voiceSessionId: string, sequence: number, data: string, samplesPerChannel: number): Promise<void> {
    await this.call('voiceAppend', { voiceSessionId, sequence, data, samplesPerChannel })
  }

  async voiceStop(voiceSessionId: string): Promise<void> {
    await this.call('voiceStop', { voiceSessionId })
  }

  async voiceCancel(voiceSessionId: string): Promise<void> {
    await this.call('voiceCancel', { voiceSessionId })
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
      toolSelection: choice.toolSelection ?? undefined,
      incognito: choice.incognito || undefined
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

  async sourceControl(workspaceId: string): Promise<WorkspaceSourceControlResult> {
    return (await this.call('sourceControl', { workspaceId })) as unknown as WorkspaceSourceControlResult
  }

  fileDiff(workspaceId: string, entry: Pick<SourceControlEntry, 'path' | 'area'> & { previousPath?: string | null | undefined }): Promise<WorkspaceFileDiffResult> {
    return this.call('fileDiff', { workspaceId, path: entry.path, area: entry.area, previousPath: entry.previousPath ?? undefined })
  }

  async sessionChanges(sessionId: string): Promise<SessionChangesResult> {
    return (await this.call('sessionChanges', { sessionId, includePatches: true })) as unknown as SessionChangesResult
  }

  async checkoutDivergence(sessionId: string): Promise<BaseBranchDivergence> {
    return (await this.call('checkoutDivergence', { sessionId })) as unknown as BaseBranchDivergence
  }

  async commitChanges(sessionId: string, message: string): Promise<CommitSessionChangesResult> {
    return (await this.call('commitChanges', { sessionId, message })) as CommitSessionChangesResult
  }

  async preparePush(sessionId: string): Promise<PreparePushSessionBranchResult> {
    return (await this.call('preparePush', { sessionId })) as PreparePushSessionBranchResult
  }

  async push(sessionId: string, approvalId: string): Promise<PushSessionBranchResult> {
    return (await this.call('push', { sessionId, approvalId })) as PushSessionBranchResult
  }

  async prepareOpenPullRequest(sessionId: string, draft: PullRequestDraft): Promise<GithubPrepareOpenPullRequestResult> {
    const { title, body, isDraft, base } = draft
    return (await this.call('prepareOpenPullRequest', { sessionId, title, body, draft: isDraft, base: base || undefined })) as GithubPrepareOpenPullRequestResult
  }

  async openPullRequest(sessionId: string, approvalId: string, draft: PullRequestDraft & { base: string }): Promise<GithubOpenPullRequestResult> {
    const { title, body, isDraft, base } = draft
    return (await this.call('openPullRequest', { sessionId, approvalId, title, body, draft: isDraft, base })) as GithubOpenPullRequestResult
  }

  attachPullRequest(sessionId: string, reference: string): Promise<{ attached: boolean; message: string }> {
    return this.call('attachPullRequest', { sessionId, reference })
  }

  async pullRequestDetail(workspaceId: string, number: number): Promise<PullRequestOverview> {
    const reply = await this.call('pullRequestDetail', { workspaceId, number })
    return { baseBranch: reply.pullRequest.baseBranch, summary: reply.pullRequest.summary as unknown as PullRequestSummary }
  }

  async mergeConfig(workspaceId: string): Promise<GithubMergeConfigResult> {
    return (await this.call('mergeConfig', { workspaceId })) as GithubMergeConfigResult
  }

  /** Prepares one GitHub action and runs it: the person confirmed it already. */
  async githubAct(workspaceId: string, action: GithubAction): Promise<GithubActResult> {
    const { approvalId } = await this.call('prepareGithubAct', { workspaceId, action })
    return this.call('githubAct', { workspaceId, approvalId })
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
  async chatLayout(): Promise<ChatLayout> {
    return this.call('chatLayout')
  }

  /** The pinned chats, in order: the Mac keeps the rest of the layout. */
  async setPinned(pinned: readonly string[]): Promise<ChatLayout> {
    return this.call('arrangeChats', { pinned: [...pinned] })
  }

  /** An empty title gives the naming back to the Mac. */
  async renameChat(sessionId: string, title: string): Promise<void> {
    await this.call('renameChat', { sessionId, title })
  }

  /** Puts a chat away; an incognito chat ends and is erased. */
  async archiveChat(sessionId: string): Promise<{ archived: boolean; worktreeDetail?: string | null | undefined }> {
    return this.call('archiveChat', { sessionId })
  }

  async archivedChats(query: string, offset: number): Promise<ArchivedChatsResult> {
    return (await this.call('archivedChats', { query, offset })) as unknown as ArchivedChatsResult
  }

  async unarchiveChat(sessionId: string): Promise<void> {
    await this.call('unarchiveChat', { sessionId })
  }

  async stopSession(sessionId: string): Promise<void> {
    await this.call('stopSession', { sessionId })
  }

  async searchEntries(sessionId: string, query: string, limit: number, offset: number): Promise<SearchSessionEntriesResult> {
    return (await this.call('searchEntries', { sessionId, query, limit, offset })) as unknown as SearchSessionEntriesResult
  }

  /** `deep` lets the Mac run a model to find related chats. */
  async searchChats(query: string, deep = false): Promise<SearchChatsResult> {
    return (await this.call('searchChats', { query, deep: deep || undefined })) as unknown as SearchChatsResult
  }

  /** Makes `entryId` the chat's head: the branch it ends moves to the front. Files never change. */
  async activateEntry(sessionId: string, entryId: string): Promise<void> {
    await this.call('activateEntry', { sessionId, entryId })
  }

  async createAside(sourceSessionId: string, harness: string, model: string | null): Promise<CreateAsideChatResult> {
    return (await this.call('createAside', { sourceSessionId, harness, model: model ?? undefined })) as unknown as CreateAsideChatResult
  }

  async trails(): Promise<TrailSummary[]> {
    return (await this.call('trails')).trails as unknown as TrailSummary[]
  }

  /** A new trail that starts with this chat. */
  async createTrail(title: string, workspaceId: string | null, sessionId: string): Promise<void> {
    await this.call('createTrail', { title, workspaceId, sessionId })
  }

  async addChatToTrail(trailId: string, sessionId: string): Promise<void> {
    await this.call('addTrailMember', { trailId, member: { kind: 'session', ref: sessionId } })
  }

  /** `restOf` reads on past the first part of a long chat. */
  async learnFromChat(sessionId: string, restOf?: string): Promise<ChatLearning> {
    return (await this.call('learnFromChat', { sessionId, restOf })) as unknown as ChatLearning
  }

  async chatLearning(runId: string): Promise<ChatLearning> {
    return (await this.call('chatLearning', { runId })) as unknown as ChatLearning
  }

  /** Approves or rejects proposed records; resolves to the first refusal, if any. */
  async reviewMemory(scopeKey: string, approve: readonly string[], reject: readonly string[]): Promise<string | null> {
    const reply = await this.call('reviewMemory', { scopeKey, approve: [...approve], reject: [...reject] })
    return reply.refused[0]?.reason ?? null
  }

  async deleteMemory(recordId: string): Promise<void> {
    await this.call('deleteMemory', { recordId })
  }

  async packetAudit(sessionId: string): Promise<MemoryPacketAudit> {
    return (await this.call('packetAudit', { sessionId })) as unknown as MemoryPacketAudit
  }

  /** The protocol publishes no schema for this reply, so it is read here, against the fields the app shows. */
  async learningState(workspaceId: string): Promise<LearningState> {
    const parsed = LearningStateShape.safeParse(await this.call('learningState', { workspaceId }))
    if (!parsed.success) {
      throw new UnreadableReply(METHODS.learningState.method)
    }
    return parsed.data as unknown as LearningState
  }

  async runLearning(workspaceId: string): Promise<LearningRun> {
    return (await this.call('runLearning', { triggerKind: 'manual', workspaceId })) as LearningRun
  }

  async approveLearning(runId: string): Promise<void> {
    await this.call('approveLearning', { runId })
  }

  async cancelLearning(runId: string): Promise<void> {
    await this.call('cancelLearning', { runId })
  }

  async listNotes(query: string): Promise<NoteRow[]> {
    return (await this.call('listNotes', { query: query || undefined })).notes
  }

  readPage(id: string): Promise<NotePageReply> {
    return this.call('readPage', { id })
  }

  /** A page with no title takes its name from its first line, as on the desktop. */
  createPage(title: string | null, content: string): Promise<NoteRow> {
    return this.call('createPage', { title, content })
  }

  /** Writes the page's whole text. `baseSeq` makes the Mac refuse it if the page changed since it was read. */
  async editPage(id: string, body: string, baseSeq: number): Promise<number> {
    return (await this.call('editPage', { id, text: body, baseSeq })).seq
  }

  captureNote(body: string): Promise<NoteRow> {
    return this.call('captureNote', { body })
  }

  async usageSummary(params: SummaryParams): Promise<UsageSummaryResult> {
    return (await this.call('usageSummary', params as unknown as Record<string, unknown>)) as unknown as UsageSummaryResult
  }

  async providerUsage(): Promise<UsageOverviewSnapshot[]> {
    return (await this.call('providerUsage')).providers as unknown as UsageOverviewSnapshot[]
  }

  async limitRecovery(sessionId: string, act?: 'resume' | 'cancel'): Promise<LimitRecoveryView | null> {
    const key = act === 'resume' ? 'resumeRecovery' : act === 'cancel' ? 'cancelRecovery' : 'limitRecovery'
    return ((await this.call(key, { sessionId })).recovery ?? null) as LimitRecoveryView | null
  }

  /** Clones into the Mac's own projects folder; resolves to the Mac's state with the new project. */
  async cloneRepo(url: string): Promise<BridgeState> {
    return (await this.call('cloneRepo', { url })) as unknown as BridgeState
  }

  async searchRepos(query: string): Promise<Repo[]> {
    return (await this.call('searchRepos', { query })).repositories
  }

  async sidebarPulls(refresh = false): Promise<ChatPulls[]> {
    return (await this.call('sidebarPulls', { refresh: refresh || undefined })).chats as unknown as ChatPulls[]
  }

  async readTrail(trailId: string): Promise<TrailDetail> {
    return (await this.call('readTrail', { trailId })).trail as unknown as TrailDetail
  }

  async marketplace(): Promise<MarketplaceCatalog> {
    const parsed = MarketplaceShape.safeParse(await this.call('marketplace'))
    if (!parsed.success) {
      throw new UnreadableReply(METHODS.marketplace.method)
    }
    return parsed.data as unknown as MarketplaceCatalog
  }

  /** `status` left out lists the saved ones. */
  memories(scopeKey: string, status: 'proposed' | undefined, cursor?: string): Promise<MemoryPage> {
    return this.call('memories', { scopeKey, status, cursor })
  }

  async approveMemory(recordId: string): Promise<void> {
    await this.call('approveMemory', { recordId })
  }

  async rejectMemory(recordId: string): Promise<void> {
    await this.call('rejectMemory', { recordId })
  }

  async tasteRules(status: 'proposed' | 'active' | 'paused'): Promise<MemoryRow[]> {
    return (await this.call('tasteRules', { status })).rules
  }

  async setTasteRule(recordId: string, state: 'active' | 'paused'): Promise<MemoryRow> {
    return this.call('setTasteRule', { recordId, state })
  }

  async workflows(): Promise<Workflow[]> {
    return (await this.call('workflows')).workflows
  }

  async workflowRuns(workflowId: string, limit: number): Promise<WorkflowRunRow[]> {
    return (await this.call('workflowRuns', { workflowId, limit })).runs
  }

  /** `requestId` lets the Mac start the run once however often this is sent. */
  async runWorkflow(workflowId: string, requestId: string): Promise<WorkflowRunRow> {
    return (await this.call('runWorkflow', { workflowId, requestId })).run
  }

  async setWorkflowEnabled(workflowId: string, enabled: boolean): Promise<void> {
    await this.call('setWorkflowEnabled', { workflowId, enabled })
  }

  async cancelWorkflowRun(runId: string): Promise<void> {
    await this.call('cancelWorkflowRun', { runId })
  }

  /** Starts the provider's own login in a Mac terminal; resolves to where it runs. */
  startLogin(provider: string): Promise<{ workspaceId: string; terminalId: string }> {
    return this.call('startLogin', { provider })
  }

  async cancelLogin(provider: string): Promise<void> {
    await this.call('cancelLogin', { provider })
  }


  async writeTerminal(workspaceId: string, terminalId: string, data: string): Promise<void> {
    await this.call('writeTerminal', { workspaceId, terminalId, data })
  }

  attention(afterSequence: number | undefined, limit: number): Promise<AttentionPage> {
    return this.call('attention', { afterSequence, limit, unseenOnly: true })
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
