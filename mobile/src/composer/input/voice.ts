// Dictation: the phone records, the Mac turns the words into text. The shared
// controller owns the take; this file gives it a microphone and the Mac.

import {
  pcm16Level,
  pcm16ToBase64,
  VoiceDictationController,
  type VoiceCaptureHandle,
  type VoiceChunk,
  type VoiceDraft,
  type VoiceProviderId,
  type VoiceTranscriptEvent,
  type VoiceView
} from '@bridge/shared'
import { requestRecordingPermissionsAsync, setAudioModeAsync, useAudioStream, type AudioStreamBuffer } from 'expo-audio'
import { useEffect, useLayoutEffect, useState } from 'react'
import { AppState } from 'react-native'
import { t } from '../../i18n'
import type { MacApi } from '../../transport/rpc/methods'

const SAMPLE_RATE = 16_000
/** Half a second of audio: well under the Mac's largest chunk. */
const MOST_SAMPLES = 8_000

export type DictationSource = {
  api: Pick<MacApi, 'voiceCapabilities' | 'voiceProvider' | 'voiceStart' | 'voiceAppend' | 'voiceStop' | 'voiceCancel'>
  /** Hears every voice-transcript notification; returns how to stop. */
  listen: (onEvent: (event: VoiceTranscriptEvent) => void) => () => void
  sessionId: string | undefined
  turnActive: boolean
}

export type Dictation = VoiceView & {
  available: boolean
  /** Why the microphone cannot be used now. */
  reason: string | undefined
  busy: boolean
  start: () => void
  stop: () => void
  cancel: () => void
  retry: () => void
}

type Capability = { scope: string; provider?: VoiceProviderId; available: boolean; reason: string }

type Sink = { onChunk: (chunk: VoiceChunk) => void; onError: (error: Error) => void }

/** One buffer from the microphone as the chunks the Mac takes. */
export function chunksFrom(buffer: Pick<AudioStreamBuffer, 'data' | 'sampleRate' | 'channels'>): VoiceChunk[] {
  if (buffer.sampleRate !== SAMPLE_RATE || buffer.channels !== 1) {
    throw new Error(
      t('voice.wrongFormat', 'The microphone recorded {{rate}} Hz with {{channels}} channels. Dictation needs 16000 Hz mono.', {
        rate: buffer.sampleRate,
        channels: buffer.channels
      })
    )
  }
  const samples = new Int16Array(buffer.data, 0, Math.floor(buffer.data.byteLength / 2))
  const chunks: VoiceChunk[] = []
  for (let start = 0; start < samples.length; start += MOST_SAMPLES) {
    const part = samples.subarray(start, start + MOST_SAMPLES)
    chunks.push({ data: pcm16ToBase64(part), samplesPerChannel: part.length, level: pcm16Level(part) })
  }
  return chunks
}

export function useDictation(options: {
  source: DictationSource | undefined
  ownerKey: string
  readDraft: () => VoiceDraft
  commit: (text: string, caret: number) => void
}): Dictation {
  const [live] = useState(() => new Live(options))
  const [view, setView] = useState<VoiceView>({ state: 'idle', preview: '' })
  const [refresh, setRefresh] = useState(0)
  const [capability, setCapability] = useState<Capability>({
    scope: '',
    available: false,
    reason: t('voice.checking', 'Checking dictation availability')
  })

  const { stream } = useAudioStream({
    sampleRate: SAMPLE_RATE,
    channels: 1,
    encoding: 'int16',
    onBuffer: (buffer) => {
      const to = live.sink
      if (!to) {
        return
      }
      try {
        for (const chunk of chunksFrom(buffer)) {
          to.onChunk(chunk)
        }
      } catch (error) {
        to.onError(error instanceof Error ? error : new Error(String(error)))
      }
    }
  })
  useLayoutEffect(() => {
    live.update(options, stream)
  })

  const [controller] = useState(() => createController(live, setView))

  const source = options.source
  const listen = source?.listen
  useEffect(() => {
    if (!listen) {
      return
    }
    const stop = listen((event) => controller.receive(event))
    return () => {
      stop()
      controller.cancel()
    }
  }, [controller, listen])

  useEffect(() => {
    const watch = AppState.addEventListener('change', (next) => {
      if (next !== 'active') {
        void controller.stop(t('voice.away', 'Dictation finished because Bridge went out of view.'))
      }
    })
    return () => watch.remove()
  }, [controller])

  const sessionId = source?.sessionId
  const api = source?.api
  const scope = JSON.stringify([sessionId, refresh, !!api])
  useEffect(() => {
    if (!api) {
      return
    }
    let current = true
    void (async () => {
      const provider = await api.voiceProvider()
      const result = await api.voiceCapabilities(provider === 'codex' ? sessionId : undefined)
      const found = result.providers.find((item) => item.provider === provider)
      return {
        scope,
        provider,
        available: found?.state === 'ready',
        reason: found?.unavailableReason ?? t('voice.noProvider', 'No dictation provider is ready.')
      }
    })().then(
      (next) => current && setCapability(next),
      () =>
        current &&
        setCapability({ scope, available: false, reason: t('voice.checkFailed', 'Could not check dictation availability. Retry.') })
    )
    return () => {
      current = false
    }
  }, [api, sessionId, scope])

  useLayoutEffect(() => {
    controller.draftChanged()
  })

  const checked = capability.scope === scope
  const waitForTurn = capability.provider === 'codex' && !!source?.turnActive
  const available = !!source && checked && capability.available && !waitForTurn
  const busy = view.state === 'starting' || view.state === 'recording' || view.state === 'stopping'
  const reason = available
    ? undefined
    : !checked
      ? t('voice.checking', 'Checking dictation availability')
      : waitForTurn
        ? t('voice.waitForTurn', 'Wait for the current turn to finish before dictating.')
        : capability.reason
  const provider = capability.provider

  return {
    ...view,
    available,
    reason,
    busy,
    start: () => {
      if (available && provider) {
        void controller.start(provider)
      }
    },
    stop: () => void controller.stop(),
    cancel: () => controller.cancel(),
    retry: () => {
      controller.cancel()
      setRefresh((value) => value + 1)
    }
  }
}

function need(source: DictationSource | undefined): DictationSource {
  if (!source) {
    throw new Error(t('voice.noMac', 'This chat is not connected to your Mac.'))
  }
  return source
}

type Stream = ReturnType<typeof useAudioStream>['stream']

/** What the controller's callbacks read after mount: the newest props, the stream and the open sink. */
class Live {
  stream: Stream | null = null
  sink: Sink | null = null
  constructor(public options: Parameters<typeof useDictation>[0]) {}
  update(options: Parameters<typeof useDictation>[0], stream: Stream) {
    this.options = options
    this.stream = stream
  }
}

function createController(live: Live, changed: (view: VoiceView) => void) {
  return new VoiceDictationController({
    transport: {
      start: (ownerKey, provider, sessionId) => need(live.options.source).api.voiceStart(ownerKey, provider, sessionId),
      append: (id, sequence, data, samples) => need(live.options.source).api.voiceAppend(id, sequence, data, samples),
      stop: (id) => need(live.options.source).api.voiceStop(id),
      cancel: (id) => need(live.options.source).api.voiceCancel(id)
    },
    capture: (onChunk, onError) => openMicrophone(live, { onChunk, onError }),
    readDraft: () => live.options.readDraft(),
    commit: (text, caret) => live.options.commit(text, caret),
    changed
  })
}

async function openMicrophone(live: Live, to: Sink): Promise<VoiceCaptureHandle> {
  const stream = live.stream
  if (!stream) {
    throw new Error(t('voice.noStream', 'The microphone is not ready yet. Try again.'))
  }
  const permission = await requestRecordingPermissionsAsync()
  if (!permission.granted) {
    throw new Error(t('voice.denied', 'Bridge may not use the microphone. Allow it in Settings, then try again.'))
  }
  await setAudioModeAsync({ allowsRecording: true, playsInSilentMode: true })
  live.sink = to
  try {
    await stream.start()
  } catch (error) {
    live.sink = null
    await setAudioModeAsync({ allowsRecording: false })
    throw error
  }
  return {
    stop: async () => {
      live.sink = null
      stream.stop()
      await setAudioModeAsync({ allowsRecording: false })
    }
  }
}
