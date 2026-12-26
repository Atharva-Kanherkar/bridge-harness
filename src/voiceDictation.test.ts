import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { VoiceTranscriptPayload } from "./api";
import type { VoiceStartResult } from "./protocol/generated/protocol";
import type { VoiceChunk } from "./voiceCapture";
import { insertDictation, VoiceDictationController, voiceProviderLabel, VOICE_APPEND_BYTES, VOICE_FINALIZE_TIMEOUT_MS,
  VOICE_MAX_AUDIO_BYTES, VOICE_PERMISSION_TIMEOUT_MS, VOICE_RELEASE_TIMEOUT_MS, VOICE_RPC_TIMEOUT_MS, VOICE_START_TIMEOUT_MS, type VoiceDraft, type VoiceView } from "./voiceDictation";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const contract: VoiceStartResult = {
  ownerKey: "chat-1", sessionId: "chat-1", voiceSessionId: "voice-1", provider: "codex",
  encoding: "pcm_s16_le", sampleRate: 16_000, channels: 1,
  maxChunkBytes: 65_536, maxSessionBytes: 4 * 1024 * 1024,
};
const pcm = (bytes = 3200): VoiceChunk => ({ data: "A".repeat(Math.ceil(bytes / 3) * 4), samplesPerChannel: bytes / 2 });
function setup() {
  let draft: VoiceDraft = { ownerKey: "chat-1", sessionId: "chat-1", text: "before  after\n", revision: 0, selectionStart: 7, selectionEnd: 7 };
  const transport = {
    start: vi.fn().mockResolvedValue(contract), append: vi.fn().mockResolvedValue(undefined),
    stop: vi.fn().mockResolvedValue(undefined), cancel: vi.fn().mockResolvedValue(undefined),
  };
  const capture = { stop: vi.fn().mockResolvedValue(undefined) };
  let deliver!: (chunk: VoiceChunk) => void;
  let captureError!: (error: Error) => void;
  const startCapture = vi.fn((chunk: typeof deliver, error: typeof captureError) => {
    deliver = chunk; captureError = error;
    return Promise.resolve(capture);
  });
  const changed = vi.fn<(view: VoiceView) => void>();
  const commit = vi.fn();
  const controller = new VoiceDictationController({ transport, capture: startCapture, readDraft: () => draft, changed, commit });
  const event = (kind: VoiceTranscriptPayload["kind"], fields: Partial<VoiceTranscriptPayload> = {}) => {
    controller.receive({ voiceSessionId: "voice-1", ownerKey: "chat-1", sessionId: "chat-1", provider: "codex", kind, ...fields });
  };
  return {
    controller, transport, capture, startCapture, commit, event,
    deliver: (chunk: VoiceChunk = pcm()) => deliver(chunk),
    captureError: (error: Error) => captureError(error),
    edit: (changes: Partial<VoiceDraft>) => { draft = { ...draft, ...changes, revision: draft.revision + 1 }; },
    view: () => changed.mock.calls.at(-1)![0],
    changes: changed,
    ready: async () => { await controller.start("codex"); event("started"); },
  };
}
beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("dictation draft insertion", () => {
  it("replaces only the selected span, preserving surrounding whitespace", () => {
    const draft = { ownerKey: "a", revision: 0, text: "  old text\n", selectionStart: 2, selectionEnd: 5 };
    expect(insertDictation(draft, "new")).toEqual({ text: "  new text\n", caret: 5 });
    expect(insertDictation(draft, " ")).toEqual({ text: draft.text, caret: 5 });
    expect(insertDictation({ ...draft, text: "hello!", selectionStart: 5, selectionEnd: 5 }, "world"))
      .toEqual({ text: "hello world!", caret: 11 });
  });
});

describe("dictation ownership", () => {
  it("handles revisable local speech in a fresh draft without a coding session", async () => {
    const s = setup();
    s.edit({ ownerKey: "fresh", sessionId: undefined });
    s.transport.start.mockResolvedValue({ ...contract, ownerKey: "fresh", sessionId: null, provider: "local" });
    const scope = { ownerKey: "fresh", sessionId: null, provider: "local" as const };
    await s.controller.start("local");
    expect(s.transport.start).toHaveBeenCalledWith("fresh", "local", undefined);
    s.event("started", scope);
    s.event("partial", { ...scope, text: "write a cash" });
    s.event("partial", { ...scope, text: "write a cache" });
    expect(s.view().preview).toBe("write a cache");
    expect(s.commit).not.toHaveBeenCalled();
    s.event("final", { ...scope, text: "write a cache" });
    s.event("closed", scope);
    expect(s.commit).toHaveBeenCalledWith("before write a cache after\n", 20);
  });

  it("projects speech at the captured selection without mutating the draft or republishing identical hypotheses", async () => {
    const s = setup();
    await s.ready();
    s.event("partial", { text: "spoken text" });
    expect(s.view().draftPreview).toBe("before spoken text after\n");
    const count = s.changes.mock.calls.length;
    s.event("partial", { text: "spoken text" });
    expect(s.changes).toHaveBeenCalledTimes(count);
    expect(s.commit).not.toHaveBeenCalled();
    s.controller.cancel();
    expect(s.view()).toEqual({ state: "idle", preview: "" });
  });

  it("reports a silent take without replacing text and clears the notice on retry", async () => {
    const s = setup();
    await s.ready(); s.deliver();
    await s.controller.stop();
    s.event("final", { text: "" }); s.event("closed");
    expect(s.view().notice).toMatch(/No speech/);
    expect(s.commit).not.toHaveBeenCalled();
    s.controller.cancel();
    expect(s.view().notice).toBeUndefined();
  });

  it("meters every frame without publishing a view, and ignores callbacks after capture releases", async () => {
    const s = setup();
    await s.ready();
    const published = s.changes.mock.calls.length;
    s.deliver({ ...pcm(), level: 0.04 });
    s.deliver({ ...pcm(), level: 0.75 });
    expect(s.controller.meter.at(0)).toBeCloseTo(0.5, 5);
    expect(s.controller.meter.at(1)).toBe(1);
    expect(s.changes).toHaveBeenCalledTimes(published);
    await s.controller.stop();
    const delivered = s.transport.append.mock.calls.length;
    s.deliver({ ...pcm(), level: 0.5 });
    expect(s.transport.append).toHaveBeenCalledTimes(delivered);
    expect(s.controller.meter.count).toBe(2);
    s.controller.cancel();
    await s.controller.start("codex");
    expect(s.controller.meter.count).toBe(0);
    s.controller.cancel();
  });

  it("accepts an empty final that retracts an inaccurate partial", async () => {
    const s = setup();
    await s.ready();
    s.event("partial", { text: "noise" });
    s.event("final", { text: "" });
    s.event("closed");
    expect(s.view().state).toBe("idle");
    expect(s.commit).not.toHaveBeenCalled();
  });

  it("rejects a wrong owner even when the voice and coding session IDs match", async () => {
    const s = setup();
    await s.ready();
    s.event("partial", { ownerKey: "other", text: "wrong" });
    s.event("closed", { ownerKey: "other" });
    expect(s.view()).toEqual({ state: "recording", preview: "" });
    expect(s.commit).not.toHaveBeenCalled();
    s.controller.cancel();
  });

  it("waits for ready, previews without editing, and commits only on terminal completion", async () => {
    const s = setup();
    await s.controller.start("codex");
    s.deliver();
    expect(s.view().state).toBe("starting");
    expect(s.transport.append).not.toHaveBeenCalled();
    s.event("started");
    await vi.advanceTimersByTimeAsync(0);
    expect(s.transport.append).toHaveBeenCalledWith("voice-1", 0, pcm().data, 1600);
    s.event("delta", { text: "hello" });
    expect(s.view().preview).toBe("hello");
    expect(s.commit).not.toHaveBeenCalled();
    s.event("final", { text: "hello world" });
    await s.controller.stop();
    expect(s.view().state).toBe("stopping");
    expect(s.commit).not.toHaveBeenCalled();
    s.event("closed");
    expect(s.commit).toHaveBeenCalledWith("before hello world after\n", 18);
    expect(s.capture.stop).toHaveBeenCalledTimes(1);
    expect(s.view().state).toBe("idle");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cleans a permission result after cancellation without starting a provider", async () => {
    const s = setup();
    const permission = deferred<typeof s.capture>();
    s.startCapture.mockReturnValueOnce(permission.promise);
    const start = s.controller.start("codex");
    s.controller.cancel();
    permission.resolve(s.capture);
    await start;
    expect(s.capture.stop).toHaveBeenCalledTimes(1);
    expect(s.transport.start).not.toHaveBeenCalled();
  });

  it("a late old start cancels only itself, never a replacement take", async () => {
    const s = setup();
    const started = deferred<VoiceStartResult>();
    s.transport.start.mockReturnValueOnce(started.promise);
    const oldStart = s.controller.start("codex");
    await vi.advanceTimersByTimeAsync(0);
    s.controller.cancel();
    const newCapture = { stop: vi.fn().mockResolvedValue(undefined) };
    s.startCapture.mockResolvedValueOnce(newCapture);
    s.transport.start.mockResolvedValueOnce({ ...contract, voiceSessionId: "voice-2" });
    await s.controller.start("codex");
    started.resolve(contract);
    await oldStart;
    expect(s.transport.cancel).toHaveBeenCalledWith("voice-1");
    expect(newCapture.stop).not.toHaveBeenCalled();
    s.event("started", { voiceSessionId: "voice-2" });
    s.event("error", { error: "old error" });
    expect(s.view().state).toBe("recording");
    s.controller.cancel();
  });

  it("correlates early ready events after start resolves", async () => {
    const s = setup();
    const started = deferred<VoiceStartResult>();
    s.transport.start.mockReturnValueOnce(started.promise);
    const starting = s.controller.start("codex");
    await vi.advanceTimersByTimeAsync(0);
    s.event("error", { voiceSessionId: "other", error: "stale" });
    s.event("started");
    started.resolve(contract);
    await starting;
    expect(s.view().state).toBe("recording");
    s.controller.cancel();
  });

  it.each(["error", "closed"] as const)("releases capture on provider %s", async kind => {
    const s = setup();
    await s.ready();
    s.event(kind);
    expect(s.capture.stop).toHaveBeenCalledTimes(1);
    expect(s.controller.active).toBe(false);
    s.deliver();
    s.event("delta", { text: "late" });
    expect(s.transport.append).not.toHaveBeenCalled();
    expect(s.commit).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["revision", "owner"] as const)("does not overwrite a draft after its %s changes", async mode => {
    const s = setup();
    await s.ready();
    if (mode === "owner") s.edit({ ownerKey: "chat-2" });
    else { s.edit({ text: "other" }); s.edit({ text: "before  after\n" }); }
    s.event("final", { text: "stale" });
    s.event("closed");
    expect(s.view().state).toBe("error");
    expect(s.commit).not.toHaveBeenCalled();
    expect(s.capture.stop).toHaveBeenCalledTimes(1);
  });

  it("keeps recognized words when the provider closes without finalizing, and says so", async () => {
    const s = setup();
    await s.ready();
    s.event("delta", { text: "unfinished" });
    s.event("closed");
    expect(s.view().error).toMatch(/finalized\. The words recognized so far are in your draft\./);
    expect(s.commit).toHaveBeenCalledWith("before unfinished after\n", 17);
  });

  it.each(["provider error", "append failure", "finalize timeout"] as const)("keeps finalized and provisional words after a %s", async mode => {
    const s = setup();
    await s.ready();
    s.event("final", { text: "first part" });
    s.event("partial", { text: "second part" });
    if (mode === "provider error") s.event("error", { error: "Local dictation inference failed" });
    if (mode === "append failure") {
      s.transport.append.mockRejectedValueOnce(new Error("Local dictation inference failed"));
      s.deliver();
      await vi.advanceTimersByTimeAsync(0);
    }
    if (mode === "finalize timeout") {
      await s.controller.stop();
      await vi.advanceTimersByTimeAsync(VOICE_FINALIZE_TIMEOUT_MS);
    }
    expect(s.view().state).toBe("error");
    expect(s.view().error).toMatch(/in your draft/);
    expect(s.commit).toHaveBeenCalledTimes(1);
    expect(s.commit).toHaveBeenCalledWith("before first part second part after\n", 29);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("inserts nothing when the person cancels, however much was recognized", async () => {
    const s = setup();
    await s.ready();
    s.event("partial", { text: "never mind" });
    s.controller.cancel();
    expect(s.commit).not.toHaveBeenCalled();
    expect(s.view()).toEqual({ state: "idle", preview: "" });
  });

  it("stops on device loss", async () => {
    const s = setup();
    await s.ready();
    s.captureError(new Error("device disconnected"));
    expect(s.view().error).toBe("Device disconnected.");
    expect(s.capture.stop).toHaveBeenCalledTimes(1);
  });

  it("finishes with the audio it already has when the microphone is lost mid-take", async () => {
    const s = setup();
    await s.ready();
    s.deliver();
    s.captureError(new Error("The microphone disconnected. Reconnect it and retry dictation."));
    await vi.advanceTimersByTimeAsync(0);
    expect(s.view().state).toBe("stopping");
    expect(s.transport.cancel).not.toHaveBeenCalled();
    expect(s.transport.stop).toHaveBeenCalledTimes(1);
    s.event("final", { text: "said before" }); s.event("closed");
    expect(s.commit).toHaveBeenCalledWith("before said before after\n", 18);
    expect(s.view()).toMatchObject({ state: "idle", notice: expect.stringMatching(/disconnected.*was kept/) });
  });
});

describe("dictation resource bounds", () => {
  it("holds everything said while the engine is stalled, then sends it in order in 1 second pieces", async () => {
    const s = setup();
    const stalled = deferred<void>();
    s.transport.append.mockReturnValueOnce(stalled.promise);
    await s.ready();
    // 10 seconds of 100 ms frames, each filled with its own number.
    const frames = Array.from({ length: 100 }, (_, index) => Buffer.alloc(3200, index));
    for (const frame of frames) s.deliver({ data: frame.toString("base64"), samplesPerChannel: 1600 });
    expect(s.view()).toMatchObject({ state: "recording" });
    expect(s.view().error).toBeUndefined();
    stalled.resolve();
    await vi.advanceTimersByTimeAsync(0);
    const calls = s.transport.append.mock.calls as [string, number, string, number][];
    expect(calls.map(call => call[1])).toEqual(calls.map((_, index) => index));
    expect(calls).toHaveLength(11);
    expect(Math.max(...calls.map(call => call[3] * 2))).toBe(VOICE_APPEND_BYTES);
    const sent = calls.map(call => Buffer.from(call[2], "base64"));
    expect(sent.map(part => part.length)).toEqual(calls.map(call => call[3] * 2));
    expect(Buffer.concat(sent).equals(Buffer.concat(frames))).toBe(true);
    s.controller.cancel();
  });

  it("keeps speech spoken during a slow model load, however slowly it drains afterwards", async () => {
    const s = setup();
    await s.controller.start("codex");
    for (let sent = 0; sent < 30; sent += 1) s.deliver(pcm(32_000));
    s.transport.append.mockImplementation(() => new Promise<void>(resolve => setTimeout(resolve, 900)));
    s.event("started");
    // Speech goes on in real time while the 30 seconds before it drain.
    for (let second = 0; second < 40; second += 1) {
      await vi.advanceTimersByTimeAsync(1000);
      s.deliver(pcm(32_000));
    }
    expect(s.view()).toMatchObject({ state: "recording" });
    expect(s.view().error).toBeUndefined();
    s.controller.cancel();
  });

  it("finishes rather than cancels when released before the provider is ready", async () => {
    const s = setup();
    await s.controller.start("codex");
    s.deliver();
    await s.controller.stop();
    expect(s.transport.cancel).not.toHaveBeenCalled();
    expect(s.view().state).toBe("stopping");
    expect(s.capture.stop).toHaveBeenCalledTimes(1);
    s.event("started");
    await vi.advanceTimersByTimeAsync(0);
    expect(s.transport.stop).toHaveBeenCalledWith("voice-1");
  });

  it("releases capture while startup is pending and delivers its flushed short tail", async () => {
    const s = setup();
    const started = deferred<VoiceStartResult>();
    s.transport.start.mockReturnValueOnce(started.promise);
    s.capture.stop.mockImplementationOnce(async () => { s.deliver(pcm(200)); });
    const starting = s.controller.start("codex");
    await vi.advanceTimersByTimeAsync(0);
    await s.controller.stop();
    expect(s.capture.stop).toHaveBeenCalledTimes(1);
    expect(s.view().state).toBe("stopping");
    expect(s.transport.cancel).not.toHaveBeenCalled();
    started.resolve(contract);
    s.event("started");
    await starting;
    await vi.advanceTimersByTimeAsync(0);
    expect(s.transport.append).toHaveBeenCalledWith("voice-1", 0, pcm(200).data, 100);
    expect(s.transport.stop).toHaveBeenCalledTimes(1);
  });

  it("finishes at 2 minutes of audio with a notice instead of failing", async () => {
    const s = setup();
    await s.ready();
    for (let sent = 0; sent < VOICE_MAX_AUDIO_BYTES; sent += 32_000) s.deliver(pcm(32_000));
    expect(s.view().state).toBe("recording");
    s.deliver(); s.deliver();
    await vi.advanceTimersByTimeAsync(0);
    expect(s.view().state).toBe("stopping");
    const samples = s.transport.append.mock.calls.reduce((total, call) => total + (call as unknown[] as number[])[3], 0);
    expect(samples * 2).toBe(VOICE_MAX_AUDIO_BYTES);
    expect(VOICE_MAX_AUDIO_BYTES).toBeLessThan(contract.maxSessionBytes);
    s.event("final", { text: "two minutes" }); s.event("closed");
    expect(s.commit).toHaveBeenCalledWith("before two minutes after\n", 18);
    expect(s.view()).toMatchObject({ state: "idle", notice: expect.stringMatching(/2 minutes/) });
  });

  it("does not lose a take when the microphone fails to flush or never releases", async () => {
    for (const stop of [() => Promise.reject(new Error("did not flush in time")), () => new Promise<void>(() => undefined)]) {
      const s = setup();
      await s.ready(); s.deliver();
      s.capture.stop.mockImplementationOnce(stop as never);
      void s.controller.stop();
      await vi.advanceTimersByTimeAsync(VOICE_RELEASE_TIMEOUT_MS);
      expect(s.transport.stop).toHaveBeenCalledTimes(1);
      s.event("final", { text: "kept" }); s.event("closed");
      expect(s.commit).toHaveBeenCalledWith("before kept after\n", 11);
    }
  });

  it("gives the model its full load time after a slow permission prompt", async () => {
    const s = setup();
    const permission = deferred<typeof s.capture>();
    s.startCapture.mockReturnValueOnce(permission.promise);
    const starting = s.controller.start("codex");
    await vi.advanceTimersByTimeAsync(VOICE_PERMISSION_TIMEOUT_MS - 1);
    permission.resolve(s.capture);
    await starting;
    await vi.advanceTimersByTimeAsync(VOICE_START_TIMEOUT_MS - 1);
    expect(s.view().state).toBe("starting");
    s.event("started");
    expect(s.view().state).toBe("recording");
    s.controller.cancel();
  });

  it("explains a release that came before the microphone opened", async () => {
    const s = setup();
    const permission = deferred<typeof s.capture>();
    s.startCapture.mockReturnValueOnce(permission.promise);
    const starting = s.controller.start("codex");
    await s.controller.stop();
    expect(s.view()).toMatchObject({ state: "idle", notice: expect.stringMatching(/not open yet/) });
    permission.resolve(s.capture);
    await starting;
    expect(s.capture.stop).toHaveBeenCalledTimes(1);
    expect(s.transport.start).not.toHaveBeenCalled();
  });

  it("explains a microphone that sent nothing at all", async () => {
    const s = setup();
    await s.ready();
    await s.controller.stop();
    s.event("final", { text: "" }); s.event("closed");
    expect(s.view().notice).toMatch(/sent no sound/);
  });

  it("gives finalization its own deadline after a healthy audio queue drains", async () => {
    const s = setup();
    await s.ready();
    s.transport.append.mockImplementation(() => new Promise<void>(resolve => setTimeout(resolve, 6000)));
    s.deliver(); s.deliver();
    const stopping = s.controller.stop();
    await vi.advanceTimersByTimeAsync(12000);
    await stopping;
    expect(s.view().error).toBeUndefined();
    expect(s.transport.stop).toHaveBeenCalledTimes(1);
    s.event("final", { text: "complete take" });
    s.event("closed");
    expect(s.commit).toHaveBeenCalledWith("before complete take after\n", 20);
  });

  it("cancels a release before ready when no audio was captured", async () => {
    const s = setup();
    await s.controller.start("codex");
    await s.controller.stop();
    expect(s.view().state).toBe("idle");
  });

  it("drains capture's final frame before asking the provider to stop", async () => {
    const s = setup();
    await s.ready();
    s.capture.stop.mockImplementationOnce(async () => { s.deliver(); });
    await s.controller.stop();
    expect(s.transport.append).toHaveBeenCalledTimes(1);
    expect(s.transport.append.mock.invocationCallOrder[0]).toBeLessThan(s.transport.stop.mock.invocationCallOrder[0]);
    s.event("closed");
  });

  it("times out readiness despite a successful start RPC write", async () => {
    const s = setup();
    await s.controller.start("codex");
    await vi.advanceTimersByTimeAsync(VOICE_START_TIMEOUT_MS);
    expect(s.view().error).toMatch(/ready/);
    expect(s.capture.stop).toHaveBeenCalledTimes(1);
    expect(s.transport.cancel).toHaveBeenCalledWith("voice-1");
  });

  it("a timed-out append's late rejection cannot affect another take", async () => {
    const s = setup();
    const append = deferred<void>();
    s.transport.append.mockReturnValueOnce(append.promise);
    await s.ready(); s.deliver();
    await vi.advanceTimersByTimeAsync(VOICE_RPC_TIMEOUT_MS);
    expect(s.view().error).toMatch(/timed out/);
    s.transport.start.mockResolvedValueOnce({ ...contract, voiceSessionId: "voice-2" });
    await s.controller.start("codex");
    s.event("started", { voiceSessionId: "voice-2" });
    append.reject(new Error("old rejection"));
    await vi.advanceTimersByTimeAsync(0);
    expect(s.view().state).toBe("recording");
    s.controller.cancel();
  });

  it("times out missing terminal events and cleans once", async () => {
    const s = setup();
    await s.ready(); await s.controller.stop();
    await vi.advanceTimersByTimeAsync(VOICE_FINALIZE_TIMEOUT_MS);
    expect(s.view().error).toMatch(/finish in time/);
    expect(s.capture.stop).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("commits final text when stop takes 15 seconds for batch/REST providers", async () => {
    const s = setup();
    const stopDeferred = deferred<void>();
    s.transport.stop.mockReturnValueOnce(stopDeferred.promise);
    await s.ready();
    s.deliver();
    const stopPromise = s.controller.stop();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(s.view().state).toBe("stopping");
    expect(s.view().error).toBeUndefined();
    stopDeferred.resolve();
    await stopPromise;
    s.event("final", { text: "long batch transcript" });
    s.event("closed");
    expect(s.commit).toHaveBeenCalledWith("before long batch transcript after\n", 28);
    expect(s.view().state).toBe("idle");
  });

  it("derives provider privacy label from loaded voice config without claiming local before load or in cloud mode", () => {
    expect(voiceProviderLabel(undefined)).toBeUndefined();
    const cloudLabel = voiceProviderLabel({
      provider: "cloud",
      cloudProvider: "deepgram",
      cloudProviders: [{
        id: "deepgram", name: "Deepgram", description: "", hasApiKey: true, streaming: true, models: [],
      }],
    });
    expect(cloudLabel).toBe("Cloud dictation · Deepgram");
    expect(cloudLabel).not.toContain("stays on this Mac");
    expect(voiceProviderLabel({
      provider: "local",
      cloudProvider: "deepgram",
      cloudProviders: [],
    })).toBe("Local dictation · audio stays on this Mac");
  });

  it("exposes finalized and provisional draft segments around the caret", async () => {
    const s = setup();
    s.edit({ text: "Please fix the bug.", selectionStart: 10, selectionEnd: 15 });
    s.transport.start.mockResolvedValueOnce({ ...contract, provider: "cloud" });
    await s.controller.start("cloud");
    s.event("started", { provider: "cloud" });
    s.event("final", { provider: "cloud", text: "refactor" });
    s.event("delta", { provider: "cloud", text: "all parsers" });
    expect(s.view().segments).toEqual({
      before: "Please fix",
      lead: " ",
      finalized: "refactor",
      separator: " ",
      provisional: "all parsers",
      trail: " ",
      after: "bug.",
    });
    expect(s.view().draftPreview).toBe("Please fix refactor all parsers bug.");
  });

  it("rejects an incompatible negotiated format", async () => {
    const s = setup();
    s.transport.start.mockResolvedValueOnce({ ...contract, sampleRate: 48_000 });
    await s.controller.start("codex");
    expect(s.view().error).toMatch(/unsupported audio contract/);
    expect(s.transport.cancel).toHaveBeenCalledWith("voice-1");
  });
});
