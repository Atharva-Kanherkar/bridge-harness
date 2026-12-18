import type { BridgeState, Session } from "./types";

export function upsertSession(state: BridgeState, session: Session): BridgeState {
  const index = state.sessions.findIndex(item => item.id === session.id);
  if (index >= 0) {
    const sessions = state.sessions.slice();
    sessions[index] = session;
    return { ...state, sessions };
  }
  return { ...state, sessions: [...state.sessions, session] };
}

export function addSession(state: BridgeState, session: Session): BridgeState {
  if (state.sessions.some(item => item.id === session.id)) return state;
  return { ...state, sessions: [...state.sessions, session] };
}
