// Whether a chat's turn is running, from two sources that can disagree: the
// live stream, which hears a turn start or end first, and the Mac's state,
// which is right after a gap. The newer one wins.

import { turnInFlight, type Session } from '@bridge/shared'
import type { FeedSnapshot } from './session-feed'

export function turnRunning(turn: FeedSnapshot['turn'], session: Session | undefined, stateReadAt: number): boolean {
  if (turn && turn.at >= stateReadAt) {
    return turn.running
  }
  return session ? turnInFlight(session) : false
}
