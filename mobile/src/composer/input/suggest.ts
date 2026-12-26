// The words the Mac's suggestion model would type next, asked for as the
// person pauses. The shared scheduler drops answers to older drafts.

import { createSuggestionQueue, scheduleSuggestion, type SuggestCompletionResult } from '@bridge/shared'
import { useCallback, useEffect, useRef, useState } from 'react'

export type SuggestionSource = { enabled: boolean; request: (text: string) => Promise<SuggestCompletionResult> }

export function useSuggestion(text: string, source: SuggestionSource | undefined, blocked: boolean) {
  const [result, setResult] = useState<SuggestCompletionResult>()
  const [failed, setFailed] = useState(false)
  const base = source?.request
  const [fresh, setFresh] = useState<{ base: SuggestionSource['request']; request: SuggestionSource['request'] }>()
  const generation = useRef(0)
  const [queue] = useState(createSuggestionQueue)
  const enabled = !!source?.enabled && !blocked
  const request = fresh && fresh.base === base ? fresh.request : base
  useEffect(() => {
    if (!request) {
      return
    }
    return scheduleSuggestion({
      text,
      enabled,
      request,
      onResult: setResult,
      generation,
      queue,
      onError: (reason) => setFailed(reason !== undefined)
    })
  }, [text, enabled, request, queue])
  const clear = useCallback(() => setResult(undefined), [])
  const retry = useCallback(() => {
    setFailed(false)
    if (base) {
      setFresh({ base, request: (draft) => base(draft) })
    }
  }, [base])
  return { suggestion: enabled ? result?.suggestion : undefined, failed: enabled && failed, clear, retry }
}
