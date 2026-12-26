const PCM16_MIN = -0x8000;
const PCM16_MAX = 0x7fff;

/** Sinc lobes kept on each side of the low-pass filter. */
const LOBES = 8;
/** Pass band as a share of the target's Nyquist frequency; the rest rolls off. */
const PASS_BAND = 0.9;
/** Filter table entries per input sample. */
const TABLE_STEPS = 128;

function pcm16(value: number): number {
  const clamped = Math.max(-1, Math.min(1, value));
  return clamped < 0 ? Math.round(clamped * -PCM16_MIN) : Math.round(clamped * PCM16_MAX);
}

/** Half of a symmetric Hann-windowed sinc, sampled `TABLE_STEPS` times per input sample. */
function lowPassTable(ratio: number, reach: number): Float64Array {
  const cutoff = PASS_BAND / ratio;
  return Float64Array.from({ length: Math.ceil(reach * TABLE_STEPS) + 1 }, (_, index) => {
    const distance = index / TABLE_STEPS;
    if (distance >= reach) return 0;
    const angle = Math.PI * distance * cutoff;
    return (angle === 0 ? 1 : Math.sin(angle) / angle) * (0.5 + 0.5 * Math.cos(Math.PI * distance / reach));
  });
}

/**
 * Stateful mono resampler used by both the AudioWorklet and its compatibility
 * fallback. Positions are counted from the start of the take, so 44.1/48 kHz
 * buffers split anywhere give the same output, with no dropped or repeated tail.
 *
 * Going down in rate it filters first. Without that, sound above 8 kHz (the
 * hiss of "s" and "f") folds back into the speech band as noise the model hears.
 */
export class ContinuousPcm16Resampler {
  private readonly ratio: number;
  /** Input samples on each side of a position that shape its output. */
  private readonly reach: number;
  private readonly table?: Float64Array;
  private input: number[] = [];
  /** Take position of `input[0]`. */
  private base = 0;
  private produced = 0;
  private pending: number[] = [];

  constructor(
    inputRate: number,
    targetRate = 16_000,
    private readonly chunkSamples = 1_600,
    private readonly emit: (samples: Int16Array) => void,
  ) {
    if (inputRate <= 0 || targetRate <= 0) throw new Error("Audio sample rates must be positive");
    if (!Number.isSafeInteger(chunkSamples) || chunkSamples <= 0) throw new Error("Audio chunk size must be positive");
    this.ratio = inputRate / targetRate;
    this.reach = this.ratio > 1 ? this.ratio * LOBES : 1;
    if (this.ratio > 1) this.table = lowPassTable(this.ratio, this.reach);
  }

  push(samples: Float32Array): void {
    for (const sample of samples) this.input.push(sample);
    this.drain(false);
  }

  flush(): void {
    this.drain(true);
    this.input = [];
    this.base = 0;
    this.produced = 0;
    this.emitPending(true);
  }

  private drain(final: boolean): void {
    const end = this.base + this.input.length;
    for (;;) {
      const position = this.produced * this.ratio;
      if (final ? position >= end : Math.floor(position + this.reach) >= end) break;
      this.pending.push(pcm16(this.sampleAt(position, end)));
      this.produced += 1;
      this.emitPending(false);
    }
    const consumed = Math.min(this.input.length, Math.ceil(this.produced * this.ratio - this.reach) - this.base);
    if (consumed > 0) {
      this.input = this.input.slice(consumed);
      this.base += consumed;
    }
  }

  /** The weighted input around a position. Dividing by the weights in use keeps the level at both ends. */
  private sampleAt(position: number, end: number): number {
    const last = Math.min(end - 1, Math.floor(position + this.reach));
    let sum = 0;
    let weights = 0;
    for (let index = Math.max(this.base, Math.ceil(position - this.reach)); index <= last; index += 1) {
      const distance = Math.abs(index - position);
      const weight = this.table ? this.table[Math.round(distance * TABLE_STEPS)] : 1 - distance;
      sum += this.input[index - this.base] * weight;
      weights += weight;
    }
    return weights === 0 ? 0 : sum / weights;
  }

  private emitPending(includePartial: boolean): void {
    while (this.pending.length >= this.chunkSamples || (includePartial && this.pending.length)) {
      const length = Math.min(this.chunkSamples, this.pending.length);
      this.emit(Int16Array.from(this.pending.splice(0, length)));
    }
  }
}
