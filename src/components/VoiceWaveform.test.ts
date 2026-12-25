import { expect, it } from "vitest";
import { VOICE_LEVEL_MS, VoiceMeter } from "../voiceMeter";
import { advanceHead, waveBars } from "./VoiceWaveform";

function meterOf(...levels: number[]): VoiceMeter {
  const meter = new VoiceMeter();
  for (const level of levels) meter.push(level);
  return meter;
}

it("keeps the newest levels, clamped, and reads anything else as silence", () => {
  const meter = meterOf(-1, 0.5, 7);
  expect([meter.at(-1), meter.at(0), meter.at(1), meter.at(2), meter.at(3)]).toEqual([0, 0, 0.5, 1, 0]);
  for (let index = 0; index < 1_024; index += 1) meter.push(0.25);
  expect(meter.at(2)).toBe(0);
  expect(meter.at(3)).toBe(0.25);
  meter.reset();
  expect([meter.count, meter.at(0)]).toEqual([0, 0]);
});

it("scrolls at the speed of sound, hurries only when far behind, and never overtakes", () => {
  expect(advanceHead(10, 12, VOICE_LEVEL_MS / 2)).toBe(10.5);
  expect(advanceHead(10, 16, VOICE_LEVEL_MS / 2)).toBe(12.5);
  expect(advanceHead(10, 11, VOICE_LEVEL_MS * 5)).toBe(11);
  // A new take starts its count again.
  expect(advanceHead(40, 0, 16)).toBe(0);
});

it("gives each bar its own level, newest at the right", () => {
  const [newest, middle, oldest] = waveBars(meterOf(0.1, 1, 0.4), 3, 200, 36);
  expect([newest.x, middle.x, oldest.x]).toEqual([196, 192, 188]);
  expect(middle.height).toBe(36);
  expect(newest.height).toBeLessThan(middle.height);
  expect(oldest.height).toBeLessThan(newest.height);
});

it("draws silence as quiet dots across the width, and flattens a finished take", () => {
  const silent = waveBars(meterOf(), 0, 200, 36);
  expect(silent).toHaveLength(49);
  expect(silent.every(bar => bar.height === 2 && bar.alpha <= 0.35)).toBe(true);
  expect(waveBars(meterOf(1, 1), 2, 200, 36, 0).every(bar => bar.height === 2)).toBe(true);
});
