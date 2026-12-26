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
export { chatBucket, chatListTime, chatName, chatTimestamp, byRecency, isHiddenSession, liveAgentSessions } from "./components/sidebarChats";
export type { StatusBucket } from "./components/sidebarChats";
export { earlierAnchor, mergeEntries } from "./earlierEntries";
export { describeError, friendlyError } from "./errors";
export { humanizeApprovalReason, humanizeResolution } from "./humanize";
export { offeredPermissionActions, resolutionCopy } from "./permissionActions";
export type { PermissionAction } from "./permissionActions";
export type { ApprovalDecision, AppStateDelta, ChatModelChoice, QuestionAction, TurnImage } from "./protocol/generated/protocol";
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
export { isHtmlRenderItem } from "./transcript/htmlRender";
export { isToolItem } from "./transcript/grouping";
export { isToolLive } from "./transcript/toolCall";
export { composeTranscript, planSteps } from "./transcript/compose";
export { summarizeRun } from "./transcript/runSummary";
export { MAX_IMAGE_BYTES, MAX_IMAGE_EDGE, shrinkToFit } from "./imageFit";
export type { ImageEncoder } from "./imageFit";
export { createAppStateReader } from "./appStateDelta";
export type { AppStateReader } from "./appStateDelta";
export { isWorkerSession } from "./components/sidebarChats";
export { turnInFlight } from "./sidebarRunning";
export { checkoutLabel, isMainCheckout } from "./projectTree";
