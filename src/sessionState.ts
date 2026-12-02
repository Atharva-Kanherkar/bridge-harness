import type { BridgeState, Session } from "./types";

/** Insert or replace one session in the aggregate state the app already holds. */
export function upsertSession(state: BridgeState, session: Session): BridgeState {
  const index = state.sessions.findIndex(item => item.id === session.id);
  if (index >= 0) {
    const sessions = state.sessions.slice();
    sessions[index] = session;
    return { ...state, sessions };
  }
  return { ...state, sessions: [...state.sessions, session] };
}