// Dictated words and captured PCM as plain data, shared by the desktop's web
// audio capture and the phone's native one.

export type VoiceChunk = {
  data: string;
  samplesPerChannel: number;
  /** Loudness (RMS, 0 to 1), calculated from the same captured PCM. */
  level?: number;
};

export type VoiceDraftTranscript = {
  finalized: string;
  provisional: string;
};

export function applyVoiceTranscriptDraft(
  current: VoiceDraftTranscript,
  kind: "partial" | "delta" | "final",
  text: string,
): VoiceDraftTranscript {
  if (kind === "partial") return { ...current, provisional: text };
  if (kind === "delta") {
    return { ...current, provisional: current.provisional + text };
  }
  const segment = text.trim();
  return {
    finalized: [current.finalized.trim(), segment].filter(Boolean).join(" "),
    provisional: "",
  };
}

export function renderVoiceDraft(baseDraft: string, transcript: VoiceDraftTranscript): string {
  const spoken = [transcript.finalized.trim(), transcript.provisional.trimStart()]
    .filter(Boolean)
    .join(" ");
  return [baseDraft.trimEnd(), spoken].filter(Boolean).join(" ");
}

export function pcm16ToBase64(samples: Int16Array): string {
  const bytes = new Uint8Array(samples.length * 2);
  const view = new DataView(bytes.buffer);
  for (let index = 0; index < samples.length; index += 1) {
    view.setInt16(index * 2, samples[index], true);
  }
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary);
}

export function pcm16Level(samples: Int16Array): number {
  if (!samples.length) return 0;
  let energy = 0;
  for (const sample of samples) energy += (sample / 32768) ** 2;
  return Math.sqrt(energy / samples.length);
}
