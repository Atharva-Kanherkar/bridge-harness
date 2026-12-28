/** How much sound one level covers: a capture frame of 1,280 samples at 16 kHz. */
export const VOICE_LEVEL_MS = 80;

/** Levels kept, about 80 seconds. No composer is wide enough to draw more. */
const KEPT = 1_024;

/** A room without speech stays below this, so its noise never fills the wave. */
const QUIETEST_PEAK = 0.08;
/** How fast the loudest recent level is forgotten: about 11% a second. */
const PEAK_DECAY = 0.99;

/**
 * The microphone's recent loudness, one number from 0 to 1 per captured frame,
 * measured against the loudest recent one: a soft voice and a loud one both
 * fill the wave, and neither sits flat at the top.
 * It arrives about 12 times a second, so it stays out of React state: the
 * waveform reads it as it draws, and nothing around it renders again.
 */
export class VoiceMeter {
  private readonly levels = new Float32Array(KEPT);
  private total = 0;
  private peak = QUIETEST_PEAK;

  /** Levels received since the take began. */
  get count(): number { return this.total; }

  /** `loudness` is the frame's RMS. */
  push(loudness: number): void {
    this.peak = Math.max(QUIETEST_PEAK, loudness, this.peak * PEAK_DECAY);
    this.levels[this.total % KEPT] = Math.max(0, loudness / this.peak);
    this.total += 1;
  }

  /** The level at `index`, or silence for one never received or no longer kept. */
  at(index: number): number {
    return index >= 0 && index < this.total && index >= this.total - KEPT ? this.levels[index % KEPT] : 0;
  }

  reset(): void { this.total = 0; this.peak = QUIETEST_PEAK; }
}
