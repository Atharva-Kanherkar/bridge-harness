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

/** The largest single frame capture may hand over. */
export const VOICE_MAX_CHUNK_BYTES = 65_536;
/**
 * The most audio one take holds: 2 minutes of 16 kHz PCM16. Everything captured
 * waits its turn, however slow the engine or the app is, so this is the only
 * bound on the queue. It sits below the core's 4 MiB and the engine's 130 s,
 * so a take finishes here instead of failing there.
 */
export const VOICE_MAX_AUDIO_BYTES = 120 * 32_000;
/** Waiting frames are joined up to this size (1 second) so a backlog drains fast. */
export const VOICE_APPEND_BYTES = 32_000;
/** The person may read the system's microphone prompt for a while. */
export const VOICE_PERMISSION_TIMEOUT_MS = 60_000;
// Each limit below is longer than the core's own for the same step, so the
// core gets to recover or explain itself before the window gives up.
export const VOICE_START_TIMEOUT_MS = 35_000;
export const VOICE_RPC_TIMEOUT_MS = 45_000;
export const VOICE_FINALIZE_TIMEOUT_MS = 70_000;
export const VOICE_RELEASE_TIMEOUT_MS = 3_000;
export const VOICE_MAX_DURATION_MS = 120_000;

const LIMIT_NOTICE = "Dictation finishes after 2 minutes. Start again to keep going.";
const KEPT_WORDS = "The words recognized so far are in your draft.";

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
  /** The capture's own stop, asked for once. */
  stopping?: Promise<void>;
  ready: boolean;
  /** Released before the provider was ready: finish (not cancel) once it is. */
  stopRequested?: boolean;
  finishing?: Promise<void>;
  captureReleased?: boolean;
  /** Shown once the take has finished, when it ended for a reason of its own. */
  notice?: string;
  limitReached?: boolean;
  audioLevel?: number;
  lastMeterUpdate: number;
  startingPhase: "microphone" | "model";
  queue: VoiceChunk[];
  queuedBytes: number;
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

/** Take the next frame off the queue, joined with the ones waiting behind it. */
function nextAppend(queue: VoiceChunk[], maxBytes: number): VoiceChunk {
  let samples = queue[0].samplesPerChannel;
  let count = 1;
  while (count < queue.length && (samples + queue[count].samplesPerChannel) * 2 <= maxBytes) {
    samples += queue[count].samplesPerChannel;
    count += 1;
  }
  const frames = queue.splice(0, count);
  if (count === 1) return frames[0];
  return { data: btoa(frames.map(frame => atob(frame.data)).join("")), samplesPerChannel: samples };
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
      queue: [], queuedBytes: 0, totalBytes: 0, sequence: 0,
      transcript: { finalized: "", provisional: "" }, early: [], earlyChars: 0, timers: new Set(),
    };
    this.take = take;
    this.publish(take);
    take.startTimer = this.timer(take, VOICE_PERMISSION_TIMEOUT_MS, () => this.fail(take, "The microphone did not open. Check microphone permission and retry."));
    try {
      const capture = await this.deps.capture(chunk => this.enqueue(take, chunk), error => this.captureFailed(take, error));
      if (!this.owns(take)) { void capture.stop().catch(() => undefined); return; }
      take.capture = capture;
      take.startingPhase = "model";
      // Reading the permission prompt must not use up the model's load time.
      this.clear(take, take.startTimer);
      take.startTimer = this.timer(take, VOICE_START_TIMEOUT_MS, () => this.fail(take, "Dictation did not become ready. Please retry."));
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
      take.state = take.stopRequested ? "stopping" : "recording";
      this.clear(take, take.startTimer);
      this.timer(take, VOICE_MAX_DURATION_MS, () => { void this.stop(LIMIT_NOTICE); });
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

  /** Finish the take with everything captured. `notice` says why, when the person did not ask. */
  async stop(notice?: string): Promise<void> {
    const take = this.take;
    if (!take || take.stopRequested) return;
    // A pending permission result has no capture to flush and must only clean
    // itself up later. Once capture exists, release it now, even during model
    // load: the final short frame may contain the take's only spoken words.
    if (!take.capture) {
      this.end(take, true);
      this.deps.changed({ state: "idle", preview: "", notice: "The microphone was not open yet, so nothing was recorded. Try again." });
      return;
    }
    take.stopRequested = true;
    take.notice = notice;
    take.state = "stopping";
    this.publish(take);
    await this.releaseCapture(take);
    if (!this.owns(take)) return;
    if (!take.ready && !take.queuedBytes && !take.totalBytes) { this.cancel(); return; }
    if (take.ready && take.id) await this.completeStop(take);
  }

  private completeStop(take: Take): Promise<void> {
    if (take.finishing) return take.finishing;
    take.finishing = (async () => {
      try {
        await this.releaseCapture(take);
        // Capture's tail and any backlog must drain before finalization. Every
        // append has its own deadline, so this ends without one for the whole.
        while (take.pumping && this.owns(take)) await take.pumping;
        if (!this.owns(take) || !take.id) return;
        this.timer(take, VOICE_FINALIZE_TIMEOUT_MS, () => this.fail(take, "Dictation did not finish in time."));
        await this.deps.transport.stop(take.id);
        // Completion is the terminal notification, not a pipe write.
      } catch (error) {
        this.fail(take, friendlyError(error, "Could not finish dictation."));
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

  /** The microphone is gone, but what it already recorded is still good. */
  private captureFailed(take: Take, error: Error): void {
    if (!this.owns(take) || take.stopRequested) return;
    const message = friendlyError(error, "The microphone stopped working. Please retry.");
    if (!take.capture || !(take.queuedBytes + take.totalBytes)) { this.fail(take, message); return; }
    void this.stop(`${message} Everything you said before that was kept.`);
  }

  private enqueue(take: Take, chunk: VoiceChunk): void {
    if (!this.owns(take) || take.captureReleased || take.limitReached) return;
    const bytes = chunk.samplesPerChannel * 2;
    if (!Number.isSafeInteger(bytes) || bytes <= 0 || bytes > VOICE_MAX_CHUNK_BYTES ||
        chunk.data.length > Math.ceil(bytes / 3) * 4) {
      this.fail(take, "Audio capture produced an invalid frame.");
      return;
    }
    if (take.totalBytes + take.queuedBytes + bytes > VOICE_MAX_AUDIO_BYTES) {
      take.limitReached = true;
      void this.stop(LIMIT_NOTICE);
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
        const chunk = nextAppend(take.queue, Math.min(VOICE_APPEND_BYTES, contract.maxChunkBytes));
        const bytes = chunk.samplesPerChannel * 2;
        if (bytes > contract.maxChunkBytes || take.totalBytes + bytes > contract.maxSessionBytes) {
          this.fail(take, "Dictation reached the provider's audio limit.");
          return;
        }
        const timeout = this.timer(take, VOICE_RPC_TIMEOUT_MS, () => this.fail(take, "Dictation audio delivery timed out."));
        try {
          await this.deps.transport.append(id, take.sequence, chunk.data, chunk.samplesPerChannel);
        } finally {
          this.clear(take, timeout);
        }
        if (!this.owns(take)) return;
        take.queuedBytes -= bytes;
        take.totalBytes += bytes;
        take.sequence += 1;
      }
    })().catch(error => this.fail(take, friendlyError(error, "Dictation audio delivery failed.")))
      .finally(() => {
        take.pumping = undefined;
        if (this.take === take && take.queue.length) this.pump(take);
      });
  }

  private stopCapture(take: Take): Promise<void> {
    take.stopping ??= (take.capture?.stop() ?? Promise.resolve()).catch(cause => {
      // Only the last frame can be missing. The rest of the take is intact.
      console.warn("[bridge] the microphone did not flush its last frame", cause);
    });
    return take.stopping;
  }

  private async releaseCapture(take: Take): Promise<void> {
    if (take.captureReleased) return;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      this.stopCapture(take),
      new Promise<void>(resolve => { timeout = this.timer(take, VOICE_RELEASE_TIMEOUT_MS, resolve); }),
    ]);
    this.clear(take, timeout);
    take.captureReleased = true;
  }

  private finish(take: Take): void {
    if (!this.owns(take)) return;
    if (take.transcript.provisional.trim()) {
      this.fail(take, "Dictation closed before its transcript was finalized.");
      return;
    }
    const final = take.transcript.finalized.trim();
    this.end(take, false);
    if (final) {
      const inserted = insertDictation(take.draft, final);
      this.deps.commit(inserted.text, inserted.caret);
    }
    const notice = final ? take.notice : take.totalBytes > 0
      ? "No speech detected. Check your microphone and try again."
      : "The microphone sent no sound. Check it in System Settings → Sound → Input, then try again.";
    this.deps.changed({ state: "idle", preview: "", ...(notice ? { notice } : {}) });
  }

  private fail(take: Take, error: string): void {
    if (this.take !== take) return;
    const words = [take.transcript.finalized.trim(), take.transcript.provisional.trim()].filter(Boolean).join(" ");
    // A failure must not cost the words already on screen. A draft that changed
    // or belongs to another chat is still never written to.
    const keep = !!words && sameDraft(take.draft, this.deps.readDraft());
    // Sizes and state only: never audio, never words.
    console.warn("[bridge] dictation failed", { error, provider: take.provider, state: take.state,
      sentSeconds: take.totalBytes / 32_000, waitingSeconds: take.queuedBytes / 32_000 });
    this.end(take, true);
    if (keep) {
      const inserted = insertDictation(take.draft, words);
      this.deps.commit(inserted.text, inserted.caret);
    }
    this.deps.changed({ state: "error", preview: "", error: keep ? `${error} ${KEPT_WORDS}` : error });
  }

  private end(take: Take, cancelProvider: boolean): void {
    this.take = undefined;
    for (const timer of take.timers) clearTimeout(timer);
    take.timers.clear();
    take.queue = [];
    take.early = [];
    void this.stopCapture(take);
    if (cancelProvider && take.id) void this.deps.transport.cancel(take.id).catch(() => undefined);
  }

  private clear(take: Take, timer?: ReturnType<typeof setTimeout>): void {
    if (timer === undefined) return;
    clearTimeout(timer);
    take.timers.delete(timer);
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
