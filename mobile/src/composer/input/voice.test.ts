import { expect, it, vi } from 'vitest'
import { chunksFrom } from './voice'

vi.mock('expo-audio', () => ({ useAudioStream: () => ({}), requestRecordingPermissionsAsync: async () => ({}), setAudioModeAsync: async () => {} }))

const pcm = (samples: number) => new Int16Array(Array.from({ length: samples }, (_, index) => (index % 2 ? 1000 : -1000))).buffer

it('cuts one microphone buffer into chunks the Mac takes', () => {
  const chunks = chunksFrom({ data: pcm(20_000), sampleRate: 16000, channels: 1 })
  expect(chunks.map((chunk) => chunk.samplesPerChannel)).toEqual([8000, 8000, 4000])
  for (const chunk of chunks) {
    expect(atob(chunk.data).length).toBe(chunk.samplesPerChannel * 2)
    expect(atob(chunk.data).length).toBeLessThanOrEqual(65536)
    expect(chunk.level).toBeGreaterThan(0)
  }
})

it('refuses audio the Mac cannot transcribe, and says what it got', () => {
  expect(() => chunksFrom({ data: pcm(10), sampleRate: 48000, channels: 1 })).toThrow(
    'The microphone recorded 48000 Hz with 1 channels. Dictation needs 16000 Hz mono.'
  )
  expect(() => chunksFrom({ data: pcm(10), sampleRate: 16000, channels: 2 })).toThrow('16000 Hz with 2 channels')
})
