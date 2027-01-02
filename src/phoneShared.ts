// What Bridge for iPhone (mobile/) shares with the desktop: the rules that turn
// a Mac's events into a transcript, and what a person can answer. The phone
// imports it as `@bridge/shared`, so a chat reads the same on both.
//
// Everything exported here, and everything it imports, must stay pure: no DOM,
// no Tauri. mobile/scripts/shared.test.ts checks that.

export { appendAgentEventBatch } from "./agentEvents";
export {
  answeredPending,
  attachedWindowLabels,
  attachmentUris,
  groupItems,
  projectSessionConversation,
  reasoningDisplayText,
  reduceConversation,
  sameItem,
  sameItems,
  subagentLabel,
  selectActiveBranch,
  toolCallDisplay,
  userTurnWatermark,
} from "./conversation";
export type { ConversationItem, PendingSend, Rendered } from "./conversation";
export { chatBucket, chatListTime, chatName, chatTimestamp, byRecency, isHiddenSession, liveAgentSessions, splitPinned } from "./components/sidebarChats";
export type { StatusBucket } from "./components/sidebarChats";
export { earlierAnchor, mergeEntries } from "./earlierEntries";
export { describeError, friendlyError, unavailableHarnessText } from "./errors";
export { humanizeApprovalReason, humanizeResolution } from "./humanize";
export { offeredPermissionActions, resolutionCopy } from "./permissionActions";
export type { PermissionAction } from "./permissionActions";
export type { ApprovalDecision, AppStateDelta, AppStateWindow, OlderSettledChats, ChatModelChoice, QuestionAction, TurnImage } from "./protocol/generated/protocol";
export { PROTOCOL_VERSION } from "./protocol/generated/protocol";
export { answerSummary, canSubmit, cleanAnswers, fieldAnswered, initialAnswers, questionFields } from "./questionFields";
export type { QuestionField } from "./questionFields";
export { replyPreview } from "./replyTo";
export type { ReplyTarget } from "./replyTo";
export { keyRuns, userMessageParts } from "./transcript/userMessage";
export type { FoldedPage, UserMessageParts, WordRun } from "./transcript/userMessage";
export { readWireKind } from "./transcript/wire";
export type { ToolCallDisplay } from "./transcript/toolCall";
export type { AgentEvent, BridgeState, Project, Session, SessionEntry, SessionForestSnapshot, Workspace } from "./types";
export { harnessLabel } from "./utils";
export { htmlRenderInput, isHtmlRenderItem } from "./transcript/htmlRender";
export type { HtmlRenderInput } from "./transcript/htmlRender";
export { isToolItem } from "./transcript/grouping";
export { isToolLive } from "./transcript/toolCall";
export { composeTranscript, planSteps } from "./transcript/compose";
export { modelSwitchText } from "./transcript/modelSwitch";
export { summarizeRun } from "./transcript/runSummary";
export { MAX_IMAGE_BYTES, MAX_IMAGE_EDGE, shrinkToFit } from "./imageFit";
export type { ImageEncoder } from "./imageFit";
export { createAppStateReader, createAppStateWindowReader } from "./appStateDelta";
export type { AppStateReader, AppStateWindowReader, WindowedAppState } from "./appStateDelta";
export { isWorkerSession } from "./components/sidebarChats";
export { turnInFlight } from "./sidebarRunning";
export { checkoutLabel, isMainCheckout, shortPath } from "./projectTree";
export { ACCESS_MODES, AUTO_RUN_UNATTENDED, CHAT_RUN_MODE_TEXT, CONTEXT_TEXT, SESSION_MODE_TEXT, STANDARD_SPEED, autoRunPresentation, chatLocation, chatRunModeDescription, cleanModelLabel, currentSpeed, sessionModeDescription, speedOptions, speedTiersOf } from "./composerModes";
export type { AccessMode, AutoRunTone, ChatRunMode, SpeedOption } from "./composerModes";
export { LENS_TEXT, PRESSURE_LABEL, compactCopy, compactTokens, compactionOwnerText, contextRingText, contextTone, fillsUnknown, forecastText, formatTokens, lensSummary, percentOf, roleTitle, windowComposition } from "./contextReading";
export { TOOLS_TEXT, chatToolsView, describeToolTarget, toolFigureText } from "./chatToolsView";
export type { ChatToolsView } from "./chatToolsView";
export type { ContextTone, WindowComposition } from "./contextReading";
export { MODEL_FAVORITES_STORAGE_KEY, isModelFavorite, parseModelFavorites, serializeModelFavorites, toggleModelFavorite } from "./modelFavoriteList";
export type { ModelFavorite } from "./modelFavoriteList";
export { chatAdapters, favoriteModelRows, modelGroups, modelQueryMatcher } from "./modelPickerList";
export type { FavoriteRow, ModelGroup } from "./modelPickerList";
export { carryEffort, effortIndex, effortLabel, effortLevelsFrom, effortMeaning, supportedEffortLevelsOf } from "./components/effort/effortLevels";
export type { EffortLevel } from "./components/effort/effortLevels";
export { allOn, baseChoice, fits, leavesOut, overlay, removed, switched } from "./chatToolChoice";
export type { Choice as ToolChoice } from "./chatToolChoice";
export { LONG_LIST, TOOL_SECTIONS, foldedTools, groupTools, matchesTool, sectionItems, shortLabel, toolTabs } from "./chatToolList";
export type { ToolTab } from "./chatToolList";
export { fixPrompt, orderPullRequests, prCounts, shelfLabel, shelfPhrase, taskSummary } from "./workSummary";
export type { ShelfPhrase, ShelfTone, TaskSummary } from "./workSummary";
export { chatPrKey, chatPrStatus, checkTone, freshness, orderChecks, refreshInterval } from "./chatPullRequests";
export type { CheckTone } from "./chatPullRequests";
export { settingSourceLabel } from "./chatDefaults";
export { contextPressure } from "./usage";
export type { ContextPressure } from "./usage";
export { backgroundOutcome, backgroundTaskKey, describeBackgroundTask, formatElapsed, liveBackgroundItems, runtimeIsActive } from "./backgroundTasks";
export type { BackgroundTaskView } from "./backgroundTasks";
export type { AdapterDescriptor, ChatToolItem, ChatTools, ChatToolSelection, ModelOption } from "./types";
export type { ActiveTurnInput, AutoRunState, ChatAccess, ChatAgent, ChatLaunchTarget, ContextWindow, ContextWindowReading, ContextWindowsResult, ResolvedChatSettings, SessionPullRequest, SpeedTier } from "./protocol/generated/protocol";
export { composerSlashMatches, composerSlashToken, insertComposerSlash, isLocalSlashCommand } from "./composerSlash";
export type { ComposerSlashToken } from "./composerSlash";
export { slashCommandsForHarness, slashOwnershipBadge } from "./utils";
export type { SlashCommand } from "./types";
export { appendFileMention, appendFileMentions, applyFileMention, fileMentionQuery, formatFileMention, mentionCandidates, rankFileMentions } from "./fileMentions";
export type { MentionCandidate } from "./fileMentions";
export { markSegments, mentionMatch, splitMentionPath } from "./fileMentionRows";
export type { MarkedSegment, MentionMatch, MentionPathParts } from "./fileMentionRows";
export { formatReplyPrompt, parseReplyPrompt, replyTargetFor, withReplyEntry } from "./replyTo";
export { folderName, isShellRunItem, shellCommand, shellDuration, shellRunView } from "./transcript/shellRun";
export type { ShellRunView } from "./transcript/shellRun";
export { followUpQueue } from "./sessionInput";
export type { InputDelivery } from "./sessionInput";
export { deliveryNotes } from "./conversation";
export type { DeliveryNote } from "./conversation";
export { createSuggestionQueue, scheduleSuggestion } from "./suggestionTypeahead";
export type { SuggestCompletionResult, VoiceProviderId, VoiceStartResult, VoiceTranscriptEvent } from "./protocol/generated/protocol";
export { VoiceDictationController, VOICE_MAX_DURATION_MS, buildVoiceDraftSegments, insertDictation, voiceProviderLabel } from "./voiceDictation";
export type { VoiceCaptureHandle, VoiceDraft, VoiceDraftSegments, VoiceState, VoiceTransport, VoiceView } from "./voiceDictation";
export { applyVoiceTranscriptDraft, pcm16Level, pcm16ToBase64, renderVoiceDraft } from "./voiceTranscript";
export type { VoiceChunk, VoiceDraftTranscript } from "./voiceTranscript";
export { VOICE_LEVEL_MS, VoiceMeter } from "./voiceMeter";
export { failedTurn } from "./failedTurn";
export type { FailedTurn } from "./failedTurn";
export { citedTarget, replyCopyText } from "./replyTo";
export { commandFromFence } from "./terminal/runCommand";
export { HALO_R, R_HEAVY, R_NORMAL, isValidDiagramSpec, layoutDiagram, truncateLabel } from "./diagramLayout";
export type { DiagramEdge, DiagramEmphasis, DiagramLayout, DiagramNode, DiagramSpec } from "./diagramLayout";
export { assemblePage } from "./html-render/pageAssembly";
export type { PageParts, RenderTheme } from "./html-render/pageAssembly";
export { mapThemeVariables } from "./html-render/themeMap";
export { restoreFailedTurnText } from "./composerDrafts";
export { RECALL_PAGE_SIZE, RECALL_UNAVAILABLE, recallPosition, recallRole } from "./sessionRecall";
export { CHAT_SEARCH_DEBOUNCE_MS, CHAT_SEARCH_MIN_CHARS, canSearchDeeper } from "./chatSearchRules";
export { markTerms, queryTerms } from "./searchMarks";
export type { MarkSegment } from "./searchMarks";
export { INCOGNITO_TEXT, harnessKeepsLine, harnessKeepsNothing } from "./incognito";
export { canLearnFrom } from "./chatLearning";
export { SIDE_CHAT_COMMANDS, parseSideChatCommand, quoteSelection } from "./sideChat";
export { resolveAsideModel } from "./asideModel";
export { chatMarkdown } from "./chatMarkdown";
export type { ArchivedChat, ArchivedChatsResult, ChatLayout, ChatLearning, ChatSearchHit, CreateAsideChatResult, MemoryPacketAudit, MemoryRecord, SearchChatsResult, SearchSessionEntriesResult, SessionRecallHit, TrailSummary } from "./protocol/generated/protocol";
export type { LearningRun, LearningState } from "./types";
export { changeTree, describeTurnEnds, fileName, patchBody } from "./turnChanges";
export type { ChangeMark, TurnChanges, TurnEnd, TurnFileChange, TurnFolder } from "./turnChanges";
export { STATUS_LABEL, STATUS_LETTER, refLabel, summarize } from "./gitStatus";
export type { ChangeSection } from "./gitStatus";
export { CHAT_CHANGES_UNAVAILABLE, changeSections, chatBaseline, emptyChanges, headLabel, scopeCut, scopeOptions, scopeSummary } from "./changesScope";
export type { ChangesScope, ChatEntry } from "./changesScope";
export { commitOutcome, commitScope, gitActionsHint, openPullRequestOutcome, prepareOutcome, pushOutcome } from "./gitActionsText";
export type { GitApproval, GitOutcome } from "./gitActionsText";
export { remoteBranchReady } from "./remoteBranch";
export { MERGE_BUTTON_LABEL, BYPASS_BUTTON_LABEL, defaultMergeSubject, initialMergeState, mayBypassRules, mergeReducer, refusedByBranchRules } from "./components/github/mergeFlow";
export type { MergeEvent, MergePhase, MergeState } from "./components/github/mergeFlow";
export type { BaseBranchDivergence, CommitSessionChangesResult, GithubAction, GithubActResult, GithubMergeConfigResult, GithubOpenPullRequestResult, GithubPrepareActResult, GithubPrepareOpenPullRequestResult, MergeStrategy, PreparePushSessionBranchResult, PullRequestCheck, PullRequestSummary, PushSessionBranchResult, SessionChangesResult, SourceControlEntry, SourceControlStatus, WorkspaceFileDiffResult, WorkspaceSourceControlResult } from "./protocol/generated/protocol";
export { offeredPullRequestActions, pullRequestAction } from "./components/github/pullRequestActions";
export type { PullRequestAction, PullRequestActionId } from "./components/github/pullRequestActions";
export { CHAT_GROUP_BY_LABELS, CHAT_SORT_BY_LABELS, CHAT_STATUS_LABELS, DEFAULT_CHAT_VIEW, agentOptions, chatRanks, filterChats, groupChats } from "./components/sidebarChats";
export type { ChatGroup, ChatGroupBy, ChatSortBy, ChatStatusFilter, ChatView } from "./components/sidebarChats";
export { limitRecoveryNotice } from "./limitRecovery";
export type { LimitRecoveryNotice } from "./limitRecovery";
export { attentionCopy, attentionToastKey } from "./attentionCopy";
export type { AttentionCopy } from "./attentionCopy";
export { buildUsageReport, enumeratePeriods, formatPercent, formatTokens as formatUsageTokens, formatUsd, formatWindowLabel, makeUsageWindow, summaryParams } from "./usageReport";
export type { UsageReport, UsageWindowDays } from "./usageReport";
export { ACCOUNT_SCOPE, kindLabel, placeLabel, rowTitle, ruleKindLabel } from "./memoryText";
export { ACTIVE_RUN_STATUSES, costLine, nextRunLabel, runAgo, runStamp, runStatusLabel, runTone, shortTrigger } from "./components/workflows/format";
export type { AttentionItem, ChatPullRequests, GithubRepoCandidate, LimitRecoveryView, Note, NotePage, ProviderUsageOverviews, SummaryParams, TrailDetail, UsageOverviewSnapshot, UsageSummaryResult, WorkflowRun, WorkflowSummary, WorkflowTrigger } from "./protocol/generated/protocol";
export { MARKETPLACE_ALIASES, authenticationLabel, categoryLabel, groupMarketplaceServices, isUnnamedService, serviceCategory, servicePopularity } from "./marketplace";
export type { MarketplaceService } from "./marketplace";
export type { MarketplaceCatalog, MarketplaceVariant } from "./types";
export { PROVIDER_LOGIN_SESSION, plainProviderLoginOutput, providerLoginCode, providerLoginTerminalId, providerLoginUrl } from "./providerLoginPresentation";
export { noteDisplayTitle, plainPreview } from "./notesDraft";
export { costSourceLabel } from "./usageReport";
export { formatReset } from "./usage";
export { overviewUsage } from "./usageOverview";
export type { UsageSnapshot } from "./usage";
export { TRAIL_STATE_LABEL, groupByDay, groupTrails, memberNoun, stageLabel, timeLabel, whenLabel } from "./trails";
export { SIGN_IN_AGENTS, agentCannotStart } from "./agentAvailability";
