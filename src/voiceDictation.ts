import type { VoiceConfigResult, VoiceStartResult, VoiceProviderId } from "./protocol/generated/protocol";
import type { VoiceTranscriptPayload as VoiceTranscriptEvent } from "./api";
import { applyVoiceTranscriptDraft, type VoiceChunk, type VoiceDraftTranscript } from "./voiceCapture";
import { friendlyError } from "./errors";

export type VoiceState = "idle" | "starting" | "recording" | "stopping" | "error";
/** Exact parts of `draftPreview` so the composer can style finalized vs provisional words separately. */
export type VoiceDraftSegments = {
  before: string;
  lead: string;
  finalized: string;
  separator: string;
  provisional: string;
  trail: string;
  after: string;
};
export type VoiceView = {
  state: VoiceState;
  preview: string;
  draftPreview?: string;
  segments?: VoiceDraftSegments;
  audioLevel?: number;
  startingPhase?: "microphone" | "model";
  error?: string;
  notice?: string;
};
export type VoiceDraft = {
  ownerKey: string;
  sessionId?: string;
  text: string;
  revision: number;
  selectionStart: number;
  selectionEnd: number;
};
export type VoiceCaptureHandle = { stop(): Promise<void> };
export type VoiceTransport = {
  start(ownerKey: string, provider: VoiceProviderId, sessionId?: string): Promise<VoiceStartResult>;
  append(id: string, sequence: number, data: string, samples: number): Promise<void>;
  stop(id: string): Promise<void>;
  cancel(id: string): Promise<void>;
};
type Dependencies = {
  transport: VoiceTransport;
  capture(onChunk: (chunk: VoiceChunk) => void, onError: (error: Error) => void): Promise<VoiceCaptureHandle>;
  readDraft(): VoiceDraft;
  commit(text: string, caret: number): void;
  changed(view: VoiceView): void;
};

// Bounds include an in-flight frame. Never accumulate minutes of audio behind
// a slow RPC or while the user/provider is still preparing a recording.
export const VOICE_QUEUE_BYTES = 64_000;
// The local engine loads a model before it is ready, which can take many
// seconds. Audio spoken meanwhile is kept (bounded) so the first words survive.
export const VOICE_PREROLL_BYTES = 640_000;
export const VOICE_START_TIMEOUT_MS = 30_000;
export const VOICE_RPC_TIMEOUT_MS = 10_000;
export const VOICE_DRAIN_TIMEOUT_MS = 30_000;
export const VOICE_FINALIZE_TIMEOUT_MS = 35_000;
export const VOICE_MAX_DURATION_MS = 120_000;

/** Derive the mic tooltip/description from loaded config so cloud mode never claims audio stays local. */
export function voiceProviderLabel(
  config?: Pick<VoiceConfigResult, "provider" | "cloudProvider" | "cloudProviders">,
): string | undefined {
  if (!config) return undefined;
  if (config.provider === "cloud") {
    const providerName = config.cloudProviders.find(p => p.id === config.cloudProvider)?.name ?? "Cloud";
    return `Cloud dictation · ${providerName}`;
  }
  return "Local dictation · audio stays on this Mac";
}
const MAX_EARLY_EVENTS = 32;
const MAX_TRANSCRIPT_CHARS = 64_000;

type Take = {
  draft: VoiceDraft;
  provider: VoiceProviderId;
  state: VoiceState;
  id?: string;
  contract?: VoiceStartResult;
  capture?: VoiceCaptureHandle;
  releasing?: Promise<void>;
  ready: boolean;
  /** Released before the provider was ready: finish (not cancel) once it is. */
  stopRequested?: boolean;
  finishing?: Promise<void>;
  captureReleased?: boolean;
  audioLevel?: number;
  lastMeterUpdate: number;
  startingPhase: "microphone" | "model";
  queue: VoiceChunk[];
  queuedBytes: number;
  /** Previously admitted startup bytes are exempt from the live backlog cap. */
  prerollBytes: number;
  totalBytes: number;
  sequence: number;
  pumping?: Promise<void>;
  transcript: VoiceDraftTranscript;
  early: VoiceTranscriptEvent[];
  earlyChars: number;
  timers: Set<ReturnType<typeof setTimeout>>;
  startTimer?: ReturnType<typeof setTimeout>;
};

function sameDraft(left: VoiceDraft, right: VoiceDraft): boolean {
  return left.ownerKey === right.ownerKey && left.sessionId === right.sessionId && left.revision === right.revision && left.text === right.text;
}

/** Preserve all surrounding text and replace exactly the captured selection. */
export function insertDictation(draft: VoiceDraft, transcript: string): { text: string; caret: number } {
  const words = transcript.trim();
  if (!words) return { text: draft.text, caret: draft.selectionEnd };
  const start = Math.max(0, Math.min(draft.text.length, draft.selectionStart));
  const end = Math.max(start, Math.min(draft.text.length, draft.selectionEnd));
  const before = draft.text.slice(0, start);
  const after = draft.text.slice(end);
  const lead = before && !/[\s([{]$/.test(before) ? " " : "";
  const trail = after && !/^[\s,.;:!?)\]}]/.test(after) ? " " : "";
  return { text: before + lead + words + trail + after, caret: before.length + lead.length + words.length };
}

/** Build the exact draft segments (surrounding text + finalized + provisional) for live overlay rendering. */
export function buildVoiceDraftSegments(
  draft: VoiceDraft,
  transcript: VoiceDraftTranscript,
): VoiceDraftSegments | undefined {
  const finalized = transcript.finalized.trim();
  const provisional = transcript.provisional.trim();
  if (!finalized && !provisional) return undefined;
  const start = Math.max(0, Math.min(draft.text.length, draft.selectionStart));
  const end = Math.max(start, Math.min(draft.text.length, draft.selectionEnd));
  const before = draft.text.slice(0, start);
  const after = draft.text.slice(end);
  const lead = before && !/[\s([{]$/.test(before) ? " " : "";
  const trail = after && !/^[\s,.;:!?)\]}]/.test(after) ? " " : "";
  const separator = finalized && provisional ? " " : "";
  return { before, lead, finalized, separator, provisional, trail, after };
}

/** A take object is its generation token. No continuation may act on a newer take. */
export class VoiceDictationController {
  private take?: Take;

  constructor(private readonly deps: Dependencies) {}

  get active(): boolean { return this.take !== undefined; }

  draftChanged(): void {
    if (this.take && !sameDraft(this.take.draft, this.deps.readDraft())) {
      this.fail(this.take, "The draft changed. Dictation was cancelled without replacing your text.");
    }
  }

  async start(provider: VoiceProviderId): Promise<void> {
    if (this.take) return;
    const take: Take = {
      draft: { ...this.deps.readDraft() }, provider, state: "starting", ready: false, startingPhase: "microphone", lastMeterUpdate: -Infinity,
      queue: [], queuedBytes: 0, prerollBytes: 0, totalBytes: 0, sequence: 0,
      transcript: { finalized: "", provisional: "" }, early: [], earlyChars: 0, timers: new Set(),
    };
    this.take = take;
    this.publish(take);
    take.startTimer = this.timer(take, VOICE_START_TIMEOUT_MS, () => this.fail(take, "Dictation did not become ready. Check microphone permission and retry."));
    try {
      const capture = await this.deps.capture(chunk => this.enqueue(take, chunk), error => this.fail(take, friendlyError(error, "The microphone stopped working. Please retry.")));
      if (!this.owns(take)) { void capture.stop().catch(() => undefined); return; }
      take.capture = capture;
      take.startingPhase = "model";
      this.publish(take);
      const started = await this.deps.transport.start(take.draft.ownerKey, provider, take.draft.sessionId);
      if (!this.owns(take)) { void this.deps.transport.cancel(started.voiceSessionId).catch(() => undefined); return; }
      take.id = started.voiceSessionId;
      take.contract = started;
      if (started.ownerKey !== take.draft.ownerKey || (started.sessionId ?? undefined) !== take.draft.sessionId || started.provider !== provider ||
          started.encoding !== "pcm_s16_le" || started.sampleRate !== 16_000 || started.channels !== 1 ||
          started.maxChunkBytes <= 0 || started.maxSessionBytes <= 0) {
        throw new Error("The dictation provider returned an unsupported audio contract.");
      }
      // A notification can arrive before the start RPC resolves. Buffer only a
      // small amount, then correlate by the returned opaque ID before applying.
      const early = take.early;
      take.early = [];
      take.earlyChars = 0;
      for (const event of early) this.receive(event);
    } catch (error) {
      this.fail(take, friendlyError(error, "Could not start dictation."));
    }
  }

  receive(event: VoiceTranscriptEvent): void {
    const take = this.take;
    if (!take || event.ownerKey !== take.draft.ownerKey || (event.sessionId ?? undefined) !== take.draft.sessionId || event.provider !== take.provider || !this.owns(take)) return;
    if (!take.id) {
      const chars = (event.text?.length ?? 0) + (event.error?.length ?? 0);
      if (take.early.length >= MAX_EARLY_EVENTS || take.earlyChars + chars > MAX_TRANSCRIPT_CHARS) {
        this.fail(take, "Too many dictation events arrived before startup completed.");
        return;
      }
      take.early.push(event);
      take.earlyChars += chars;
      return;
    }
    if (event.voiceSessionId !== take.id) return;
    if (event.kind === "error") { this.fail(take, friendlyError(event.error, "Dictation failed.")); return; }
    if (event.kind === "closed") { this.finish(take); return; }
    if (event.kind === "started" && !take.ready) {
      take.ready = true;
      take.prerollBytes = take.queuedBytes;
      take.state = take.stopRequested ? "stopping" : "recording";
      if (take.startTimer) { clearTimeout(take.startTimer); take.timers.delete(take.startTimer); }
      this.timer(take, VOICE_MAX_DURATION_MS, () => { void this.stop(); });
      this.publish(take);
      this.pump(take);
      if (take.stopRequested) { void this.completeStop(take); return; }
    }
    if ((event.kind === "partial" || event.kind === "delta" || event.kind === "final") && typeof event.text === "string") {
      const transcript = applyVoiceTranscriptDraft(take.transcript, event.kind, event.text);
      if (transcript.finalized.length + transcript.provisional.length > MAX_TRANSCRIPT_CHARS) {
        this.fail(take, "The dictation transcript exceeded its safety limit.");
        return;
      }
      if (transcript.finalized !== take.transcript.finalized || transcript.provisional !== take.transcript.provisional) {
        take.transcript = transcript;
        this.publish(take);
      }
    }
  }

  async stop(): Promise<void> {
    const take = this.take;
    if (!take || take.stopRequested) return;
    // A pending permission result has no capture to flush and must only clean
    // itself up later. Once capture exists, release it now, even during model
    // load: the final short frame may contain the take's only spoken words.
    if (!take.capture) { this.cancel(); return; }
    take.stopRequested = true;
    take.state = "stopping";
    this.publish(take);
    const timeout = this.timer(take, VOICE_RPC_TIMEOUT_MS, () => this.fail(take, "The microphone did not release in time. Please retry."));
    try {
      await this.releaseCapture(take);
      if (!this.owns(take)) return;
      clearTimeout(timeout);
      take.timers.delete(timeout);
      if (!take.ready && !take.queuedBytes && !take.totalBytes) { this.cancel(); return; }
      if (take.ready && take.id) await this.completeStop(take);
    } catch (error) {
      this.fail(take, friendlyError(error, "Could not finish dictation."));
    } finally {
      clearTimeout(timeout);
      take.timers.delete(timeout);
    }
  }

  private completeStop(take: Take): Promise<void> {
    if (take.finishing) return take.finishing;
    take.finishing = (async () => {
      const drainTimeout = this.timer(take, VOICE_DRAIN_TIMEOUT_MS, () => this.fail(take, "Dictation audio did not finish processing in time. Please retry."));
      try {
        await this.releaseCapture(take);
        // Capture's tail and admitted preroll must drain before finalization.
        while (take.pumping && this.owns(take)) await take.pumping;
        if (!this.owns(take) || !take.id) return;
        clearTimeout(drainTimeout);
        take.timers.delete(drainTimeout);
        this.timer(take, VOICE_FINALIZE_TIMEOUT_MS, () => this.fail(take, "Dictation did not finish in time. Your draft is unchanged."));
        await this.deps.transport.stop(take.id);
        // Completion is the terminal notification, not a pipe write.
      } catch (error) {
        this.fail(take, friendlyError(error, "Could not finish dictation."));
      } finally {
        clearTimeout(drainTimeout);
        take.timers.delete(drainTimeout);
      }
    })();
    return take.finishing;
  }

  cancel(): void {
    const take = this.take;
    if (take) this.end(take, true);
    this.deps.changed({ state: "idle", preview: "" });
  }

  private owns(take: Take): boolean {
    if (this.take !== take) return false;
    if (!sameDraft(take.draft, this.deps.readDraft())) {
      this.fail(take, "The draft changed. Dictation was cancelled without replacing your text.");
      return false;
    }
    return true;
  }

  private enqueue(take: Take, chunk: VoiceChunk): void {
    if (!this.owns(take) || take.captureReleased) return;
    const bytes = chunk.samplesPerChannel * 2;
    if (!Number.isSafeInteger(bytes) || bytes <= 0 || bytes > VOICE_QUEUE_BYTES ||
        chunk.data.length > Math.ceil(bytes / 3) * 4) {
      this.fail(take, "Audio capture produced an invalid frame.");
      return;
    }
    if (take.queuedBytes + bytes > (take.ready ? VOICE_QUEUE_BYTES + take.prerollBytes : VOICE_PREROLL_BYTES)) {
      this.fail(take, "Dictation cannot keep up with the microphone. Please retry.");
      return;
    }
    take.queue.push(chunk);
    take.queuedBytes += bytes;
    if (!take.stopRequested && chunk.level !== undefined && Date.now() - take.lastMeterUpdate >= 200) {
      const level = Math.ceil(Math.max(0, Math.min(1, chunk.level)) * 5) / 5;
      if (level !== take.audioLevel) {
        take.audioLevel = level;
        take.lastMeterUpdate = Date.now();
        this.publish(take);
      }
    }
    this.pump(take);
  }

  private pump(take: Take): void {
    if (!take.queue.length || take.pumping || !take.ready || !take.id || !take.contract || !this.owns(take)) return;
    const id = take.id;
    const contract = take.contract;
    take.pumping = (async () => {
      while (take.queue.length && this.owns(take)) {
        const chunk = take.queue.shift()!;
        const bytes = chunk.samplesPerChannel * 2;
        if (bytes > contract.maxChunkBytes || take.totalBytes + bytes > contract.maxSessionBytes) {
          this.fail(take, "Dictation reached the provider's audio limit. Your draft is unchanged.");
          return;
        }
        const timeout = this.timer(take, VOICE_RPC_TIMEOUT_MS, () => this.fail(take, "Dictation audio delivery timed out."));
        try {
          await this.deps.transport.append(id, take.sequence, chunk.data, chunk.samplesPerChannel);
        } finally {
          clearTimeout(timeout);
          take.timers.delete(timeout);
        }
        if (!this.owns(take)) return;
        take.queuedBytes -= bytes;
        take.prerollBytes = Math.max(0, take.prerollBytes - bytes);
        take.totalBytes += bytes;
        take.sequence += 1;
      }
    })().catch(error => this.fail(take, friendlyError(error, "Dictation audio delivery failed.")))
      .finally(() => {
        take.pumping = undefined;
        if (this.take === take && take.queue.length) this.pump(take);
      });
  }

  private releaseCapture(take: Take): Promise<void> {
    if (!take.releasing) take.releasing = (take.capture?.stop() ?? Promise.resolve()).finally(() => { take.captureReleased = true; });
    return take.releasing;
  }

  private finish(take: Take): void {
    if (!this.owns(take)) return;
    if (take.transcript.provisional.trim()) {
      this.fail(take, "Dictation closed before its transcript was finalized. Your draft is unchanged.");
      return;
    }
    const final = take.transcript.finalized.trim();
    this.end(take, false);
    if (final) {
      const inserted = insertDictation(take.draft, final);
      this.deps.commit(inserted.text, inserted.caret);
    }
    this.deps.changed({ state: "idle", preview: "", ...(!final && take.totalBytes > 0 ? { notice: "No speech detected. Check your microphone and try again." } : {}) });
  }

  private fail(take: Take, error: string): void {
    if (this.take !== take) return;
    this.end(take, true);
    this.deps.changed({ state: "error", preview: "", error });
  }

  private end(take: Take, cancelProvider: boolean): void {
    this.take = undefined;
    for (const timer of take.timers) clearTimeout(timer);
    take.timers.clear();
    take.queue = [];
    take.early = [];
    void this.releaseCapture(take).catch(() => undefined);
    if (cancelProvider && take.id) void this.deps.transport.cancel(take.id).catch(() => undefined);
  }

  private timer(take: Take, delay: number, callback: () => void): ReturnType<typeof setTimeout> {
    const timer = setTimeout(() => {
      take.timers.delete(timer);
      if (this.take === take) callback();
    }, delay);
    take.timers.add(timer);
    return timer;
  }

  private publish(take: Take): void {
    const preview = [take.transcript.finalized, take.transcript.provisional].filter(Boolean).join(" ");
    const segments = buildVoiceDraftSegments(take.draft, take.transcript);
    const draftPreview = segments
      ? segments.before + segments.lead + segments.finalized + segments.separator + segments.provisional + segments.trail + segments.after
      : undefined;
    this.deps.changed({ state: take.state, preview,
      ...(draftPreview !== undefined ? { draftPreview } : {}),
      ...(segments ? { segments } : {}),
      ...(take.audioLevel !== undefined ? { audioLevel: take.audioLevel } : {}),
      ...(take.state === "starting" ? { startingPhase: take.startingPhase } : {}),
    });
  }
}
