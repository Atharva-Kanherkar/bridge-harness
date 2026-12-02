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

/**
 * Add a chat that was just created, keeping the copy the state already holds:
 * a refresh that arrived since the create is newer than the create's answer.
 */
export function addSession(state: BridgeState, session: Session): BridgeState {
  if (state.sessions.some(item => item.id === session.id)) return state;
  return { ...state, sessions: [...state.sessions, session] };
}
