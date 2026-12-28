// What closes each settled turn of the chat on screen, read off its rows the
// way the desktop transcript reads them.

import { describeTurnEnds, type Session, type TurnEnd } from '@bridge/shared'
import { useMemo } from 'react'
import type { FeedSnapshot } from '../session/session-feed'

export function turnEndsOf(
  chat: Pick<FeedSnapshot, 'rows' | 'items' | 'background'>,
  session: { cwd?: string | null | undefined; model?: string | null | undefined } | undefined,
  turnActive: boolean,
  now: number
): Map<string, TurnEnd> {
  return describeTurnEnds(chat.rows, chat.items, {
    liveTurn: turnActive ? chat.background.latestTurn : null,
    cwd: session?.cwd,
    sessionModel: session?.model,
    now
  })
}

export function useTurnEnds(chat: FeedSnapshot, session: Session | undefined, turnActive: boolean, now: number): ReadonlyMap<string, TurnEnd> {
  return useMemo(() => turnEndsOf(chat, session, turnActive, now), [chat, session, turnActive, now])
}
