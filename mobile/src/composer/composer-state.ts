// What the composer offers, from what is in it and what the chat is doing.

export const MAX_PHOTOS = 4

export type ComposerInput = {
  text: string
  photos: number
  online: boolean
  /** A send is waiting for the Mac's answer. */
  sending: boolean
  turnActive: boolean
}

export type ComposerState = { canSend: boolean; showStop: boolean; canStop: boolean; canAddPhoto: boolean }

export function composerState(input: ComposerInput): ComposerState {
  const filled = input.text.trim().length > 0 || input.photos > 0
  return {
    canSend: filled && input.online && !input.sending,
    showStop: input.turnActive,
    canStop: input.turnActive && input.online,
    canAddPhoto: input.photos < MAX_PHOTOS
  }
}

/** The text a failed send gives back, kept with anything typed since. */
export function restoredText(failed: string, current: string): string {
  if (!current.trim()) {
    return failed
  }
  return failed.trim() ? `${failed}\n\n${current}` : current
}
