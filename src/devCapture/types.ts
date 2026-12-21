export type DevCaptureStatus = "inbox" | "discussing" | "tracked" | "fixed" | "dismissed";

export type DevCaptureKind = "screenshot" | "video";

export interface CaptureRegion {
  x: number;
  y: number;
  width: number;
  height: number;
  viewportWidth: number;
  viewportHeight: number;
}

export interface ElementRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ElementContext {
  componentStack: string[];
  sourceLocation: string | null;
  selector: string;
  tagName: string;
  role: string | null;
  ariaLabel: string | null;
  textPreview: string | null;
  rect: ElementRect;
}

export interface AppStateContext {
  view: string;
  paradigm: string;
  selectionSummary: string;
  theme: string;
  workspaceName: string | null;
  workspaceId: string | null;
  sessionId: string | null;
  harness: string | null;
  model: string | null;
  gitSha: string | null;
  gitBranch: string | null;
  windowWidth: number;
  windowHeight: number;
  recentErrors: string[];
}

export interface DevCaptureRecord {
  id: string;
  createdAt: string;
  updatedAt: string;
  kind?: DevCaptureKind;
  note: string;
  status: DevCaptureStatus;
  region: CaptureRegion;
  element: ElementContext | null;
  appState: AppStateContext;
  thumbnailDataUri: string | null;
  hasAnnotated: boolean;
  hasCrop: boolean;
  hasVideo?: boolean;
  videoFilename?: string | null;
  videoMediaType?: string | null;
  videoDurationSec?: number | null;
  videoPath?: string | null;
  sessionId: string | null;
  sessionIds?: string[];
  issueNumber: number | null;
  issueUrl: string | null;
}

export interface WindowSnapshot {
  dataUri: string;
  gitSha: string | null;
  gitBranch: string | null;
}

export interface StartedRecording {
  recordingId: string;
  startedAt: string;
  gitSha: string | null;
  gitBranch: string | null;
}

export interface StoppedRecording {
  recordingId: string;
  recordingToken: string;
  filename: string;
  mediaType: string;
  durationSec: number;
  sizeBytes: number;
  gitSha: string | null;
  gitBranch: string | null;
}

export interface VideoPayload {
  dataBase64: string;
  mediaType: string;
  filename: string;
  sizeBytes: number;
}

export interface SaveDevCapturePayload {
  id?: string;
  kind?: DevCaptureKind;
  note: string;
  status?: DevCaptureStatus;
  region: CaptureRegion;
  element: ElementContext | null;
  appState: AppStateContext;
  annotatedDataUri?: string | null;
  cropDataUri?: string | null;
  thumbnailDataUri?: string | null;
  recordingToken?: string | null;
  videoDurationSec?: number | null;
  sessionId?: string | null;
}

export interface UpdateDevCapturePatch {
  note?: string;
  status?: DevCaptureStatus;
  sessionId?: string | null;
  sessionIds?: string[];
  issueNumber?: number | null;
  issueUrl?: string | null;
}

export interface DevCaptureSessionSummary {
  id: string;
  title: string;
  status: string;
  isRunning: boolean;
  isWaiting: boolean;
  workspaceId: string | null;
  workspaceName: string | null;
  harness: string;
  startedAt: string | null;
}

export interface FileGithubIssueRequest {
  id: string;
  title: string;
  body: string;
  parentIssue?: string | null;
  repo?: string | null;
  labels?: string[];
  includeCrop?: boolean;
  cwd?: string | null;
}

export interface FiledGithubIssue {
  number: number | null;
  url: string;
  record: DevCaptureRecord;
}
