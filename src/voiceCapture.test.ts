import { afterEach, describe, expect, it, vi } from "vitest";
import {
  VoiceCapture,
  applyVoiceTranscriptDraft,
  pcm16ToBase64,
  pcm16Level,
  renderVoiceDraft,
  resampleToPcm16,
} from "./voiceCapture";
import { ContinuousPcm16Resampler } from "./voiceResampler";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("voice capture conversion", () => {
  it("downsamples, flushes the tail, and clamps mono float audio to signed PCM16", () => {
    expect(Array.from(resampleToPcm16(new Float32Array(6).fill(2), 32_000, 16_000))).toEqual([32767, 32767, 32767]);
    expect(Array.from(resampleToPcm16(new Float32Array(6).fill(-2), 32_000, 16_000))).toEqual([-32768, -32768, -32768]);
    expect(Array.from(resampleToPcm16(new Float32Array([-2, 0.5, 2]), 16_000, 16_000))).toEqual([-32768, 16384, 32767]);
  });

  it.each([44_100, 48_000])("keeps speech and drops sound that would fold into it from %i Hz", inputRate => {
    const level = (frequency: number) => {
      const tone = Float32Array.from({ length: inputRate }, (_, index) => 0.5 * Math.sin(2 * Math.PI * frequency * index / inputRate));
      const middle = resampleToPcm16(tone, inputRate).slice(200, -200);
      return Math.sqrt(middle.reduce((sum, sample) => sum + sample * sample, 0) / middle.length) / (0.5 * 32_767 / Math.SQRT2);
    };
    for (const speech of [300, 1_000, 3_000]) expect(level(speech)).toBeCloseTo(1, 1);
    for (const hiss of [9_000, 10_000, 12_000]) expect(level(hiss)).toBeLessThan(0.01);
  });

  it("encodes the little-endian bytes without changing the sample payload", () => {
    vi.stubGlobal("btoa", (value: string) => Buffer.from(value, "binary").toString("base64"));
    const samples = new Int16Array([0x1234, -2]);
    expect(Array.from(Buffer.from(pcm16ToBase64(samples), "base64")))
      .toEqual([0x34, 0x12, 0xfe, 0xff]);
  });

  it("reports actual input energy, with silence at zero and a bounded level", () => {
    expect(pcm16Level(new Int16Array([0, 0]))).toBe(0);
    expect(pcm16Level(new Int16Array())).toBe(0);
    expect(pcm16Level(new Int16Array([1024, -1024]))).toBe(0.03125);
    expect(pcm16Level(new Int16Array([32767, -32768]))).toBeCloseTo(1, 4);
  });

  it("does not invent a sample for an empty input buffer", () => {
    expect(resampleToPcm16(new Float32Array(), 48_000)).toHaveLength(0);
  });

  it.each([16_000, 44_100, 48_000])("keeps continuous phase across arbitrary %i Hz input buffers", inputRate => {
    const input = Float32Array.from({ length: 997 }, (_, index) => Math.sin(index / 19));
    const run = (boundaries: number[]) => {
      const output: number[] = [];
      const resampler = new ContinuousPcm16Resampler(inputRate, 16_000, 73, chunk => output.push(...chunk));
      let offset = 0;
      for (const length of boundaries) {
        resampler.push(input.slice(offset, offset + length));
        offset += length;
      }
      if (offset < input.length) resampler.push(input.slice(offset));
      resampler.flush();
      return output;
    };
    expect(run([127, 3, 251, 1, 89])).toEqual(run([997]));
  });

  it("flushes a take shorter than one target sample interval", () => {
    const output: number[] = [];
    const resampler = new ContinuousPcm16Resampler(48_000, 16_000, 1_600, chunk => output.push(...chunk));
    resampler.push(new Float32Array([0.25]));
    resampler.flush();
    expect(output).toEqual([8192]);
  });
});

describe("voice draft projection", () => {
  it("replaces revised hypotheses, including empty retractions, without duplication", () => {
    let value = { finalized: "", provisional: "" };
    value = applyVoiceTranscriptDraft(value, "partial", "write a cash");
    value = applyVoiceTranscriptDraft(value, "partial", "write a cache");
    expect(value.provisional).toBe("write a cache");
    value = applyVoiceTranscriptDraft(value, "partial", "");
    expect(value.provisional).toBe("");
    value = applyVoiceTranscriptDraft(value, "final", "write a cache");
    expect(value).toEqual({ finalized: "write a cache", provisional: "" });
  });
  it("preserves the existing draft and replaces only the provisional phrase", () => {
    let transcript = applyVoiceTranscriptDraft(
      { finalized: "", provisional: "" },
      "delta",
      "hello wor",
    );
    expect(renderVoiceDraft("existing draft", transcript)).toBe("existing draft hello wor");

    transcript = applyVoiceTranscriptDraft(transcript, "final", "hello world");
    expect(renderVoiceDraft("existing draft", transcript)).toBe("existing draft hello world");

    transcript = applyVoiceTranscriptDraft(transcript, "delta", " again");
    expect(renderVoiceDraft("existing draft", transcript)).toBe("existing draft hello world again");
  });
});

describe("voice capture lifecycle", () => {
  function captureMocks() {
    const track = { stop: vi.fn() };
    const stream = { getTracks: () => [track] };
    const source = { connect: vi.fn(), disconnect: vi.fn() };
    const processor = { onaudioprocess: null, connect: vi.fn(), disconnect: vi.fn() };
    const mute = { gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() };
    const context = {
      state: "running",
      resume: vi.fn().mockResolvedValue(undefined),
      sampleRate: 48_000,
      destination: {},
      createMediaStreamSource: vi.fn(() => source),
      createScriptProcessor: vi.fn(() => processor),
      createGain: vi.fn(() => mute),
      close: vi.fn().mockResolvedValue(undefined),
    };
    vi.stubGlobal("navigator", {
      mediaDevices: { getUserMedia: vi.fn().mockResolvedValue(stream) },
    });
    vi.stubGlobal("AudioContext", vi.fn(() => context));
    return { context, mute, processor, source, stream, track };
  }

  function workletMocks() {
    const mocks = captureMocks();
    const port = { onmessage: null as ((event: MessageEvent) => void) | null, postMessage: vi.fn(), close: vi.fn() };
    const worklet = { port, onprocessorerror: null as (() => void) | null, connect: vi.fn(), disconnect: vi.fn() };
    Object.assign(mocks.context, { audioWorklet: { addModule: vi.fn().mockResolvedValue(undefined) } });
    vi.stubGlobal("AudioWorkletNode", vi.fn(() => worklet));
    return { ...mocks, port, worklet };
  }

  it.each([
    ["NotAllowedError", "Privacy & Security"],
    ["NotFoundError", "Sound → Input"],
    ["NotReadableError", "other apps"],
  ])("explains how to recover from %s without opening an audio context", async (name, instruction) => {
    captureMocks();
    vi.mocked(navigator.mediaDevices.getUserMedia).mockRejectedValueOnce(new DOMException("opaque platform error", name));
    await expect(VoiceCapture.start(vi.fn())).rejects.toThrow(instruction);
    expect(AudioContext).not.toHaveBeenCalled();
  });

  it("prefers the packaged worklet and waits for its tail acknowledgement before releasing the mic", async () => {
    const mocks = workletMocks();
    const chunks = vi.fn();
    const capture = await VoiceCapture.start(chunks);
    const stopping = capture.stop();
    expect(mocks.port.postMessage).toHaveBeenCalledWith({ type: "flush" });
    expect(mocks.track.stop).not.toHaveBeenCalled();

    const samples = Int16Array.from([1, -2, 3]);
    mocks.port.onmessage?.({ data: { type: "chunk", samples: samples.buffer } } as MessageEvent);
    mocks.port.onmessage?.({ data: { type: "flushed" } } as MessageEvent);
    await stopping;

    expect(chunks).toHaveBeenCalledWith({ data: expect.any(String), samplesPerChannel: 3, level: expect.any(Number) });
    expect(mocks.track.stop).toHaveBeenCalledTimes(1);
    expect(mocks.worklet.disconnect).toHaveBeenCalledTimes(1);
    expect(mocks.port.close).toHaveBeenCalledTimes(1);
  });

  it("cancels a pending flush and still releases the mic when the worklet crashes", async () => {
    vi.useFakeTimers();
    const mocks = workletMocks();
    const onError = vi.fn();
    const capture = await VoiceCapture.start(vi.fn(), onError);
    const stopping = capture.stop();
    expect(vi.getTimerCount()).toBe(1);

    mocks.worklet.onprocessorerror?.();
    await expect(stopping).rejects.toThrow("audio processor stopped unexpectedly");

    expect(vi.getTimerCount()).toBe(0);
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({
      message: "The microphone audio processor stopped unexpectedly.",
    }));
    expect(mocks.track.stop).toHaveBeenCalledTimes(1);
    expect(mocks.context.close).toHaveBeenCalledTimes(1);
  });

  it("resumes a suspended context before recording", async () => {
    const mocks = captureMocks();
    mocks.context.state = "suspended";
    const capture = await VoiceCapture.start(vi.fn());
    expect(mocks.context.resume).toHaveBeenCalledTimes(1);
    await capture.stop();
  });

  it("releases the mic when resuming the context fails", async () => {
    const mocks = captureMocks();
    mocks.context.state = "suspended";
    mocks.context.resume.mockRejectedValue(new Error("resume denied"));
    await expect(VoiceCapture.start(vi.fn())).rejects.toThrow("resume denied");
    expect(mocks.track.stop).toHaveBeenCalledTimes(1);
    expect(mocks.context.close).toHaveBeenCalledTimes(1);
  });

  it("reports a microphone that stays interrupted, but not one that comes back", async () => {
    vi.useFakeTimers();
    const mocks = captureMocks();
    const context = mocks.context as typeof mocks.context & { onstatechange?: (() => void) | null };
    const onError = vi.fn();
    const capture = await VoiceCapture.start(vi.fn(), onError);
    context.state = "interrupted";
    context.onstatechange?.();
    expect(context.resume).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_000);
    context.state = "running";
    context.onstatechange?.();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(onError).not.toHaveBeenCalled();

    context.state = "interrupted";
    context.onstatechange?.();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining("interrupted") }));
    await capture.stop();
    expect(context.onstatechange).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("reports a track the system keeps muted", async () => {
    vi.useFakeTimers();
    const mocks = captureMocks();
    const listeners = new Map<string, () => void>();
    Object.assign(mocks.track, {
      addEventListener: (name: string, listener: () => void) => { listeners.set(name, listener); },
      removeEventListener: (name: string) => { listeners.delete(name); },
    });
    const onError = vi.fn();
    const capture = await VoiceCapture.start(vi.fn(), onError);
    listeners.get("mute")!();
    listeners.get("unmute")!();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(onError).not.toHaveBeenCalled();
    listeners.get("mute")!();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(onError).toHaveBeenCalledTimes(1);
    await capture.stop();
    expect(listeners.size).toBe(0);
  });

  it("releases tracks and audio nodes exactly once", async () => {
    const mocks = captureMocks();
    const capture = await VoiceCapture.start(vi.fn());
    await capture.stop();
    await capture.stop();

    expect(mocks.track.stop).toHaveBeenCalledTimes(1);
    expect(mocks.source.disconnect).toHaveBeenCalledTimes(1);
    expect(mocks.processor.disconnect).toHaveBeenCalledTimes(1);
    expect(mocks.mute.disconnect).toHaveBeenCalledTimes(1);
    expect(mocks.context.close).toHaveBeenCalledTimes(1);
  });

  it("releases the microphone when audio graph setup fails", async () => {
    const mocks = captureMocks();
    mocks.context.createMediaStreamSource.mockImplementation(() => {
      throw new Error("audio graph unavailable");
    });

    await expect(VoiceCapture.start(vi.fn())).rejects.toThrow("audio graph unavailable");
    expect(mocks.track.stop).toHaveBeenCalledTimes(1);
    expect(mocks.context.close).toHaveBeenCalledTimes(1);
  });

  it("still releases tracks when disconnecting a node throws", async () => {
    const mocks = captureMocks();
    mocks.source.disconnect.mockImplementation(() => { throw new Error("already detached"); });
    const capture = await VoiceCapture.start(vi.fn());
    await capture.stop();
    expect(mocks.track.stop).toHaveBeenCalledTimes(1);
    expect(mocks.context.close).toHaveBeenCalledTimes(1);
  });
});
