// How long each kind of request may take before it fails as `timeout`.

export type MethodClass = 'probe' | 'read' | 'write' | 'long' | 'download'

export const CLASS_TIMEOUT_MS: Readonly<Record<MethodClass, number>> = {
  /** Liveness and the handshake: a Mac that is there answers at once. */
  probe: 8_000,
  read: 15_000,
  /** Starting a turn or writing input can wait on the agent's process. */
  write: 30_000,
  /** Replays and history pages can be large. */
  long: 60_000,
  /** A clone downloads a whole repository, which can take minutes. */
  download: 900_000
}

const METHOD_CLASS: Readonly<Record<string, MethodClass>> = {
  'protocol/handshake': 'probe',
  'health/health': 'probe',
  // The agent's process starts, or resumes, inside these calls.
  'sessions/submit_input': 'long',
  'sessions/create_configured_chat_session': 'write',
  'sessions/interrupt_turn': 'write',
  'approvals/resolve_approval': 'write',
  'approvals/resolve_question': 'write',
  'state/get_app_state_delta': 'long',
  'sessions/get_session_forest': 'long',
  'sessions/get_earlier_entries': 'long',
  'workspaces/clone_workspace_repo': 'download',
  'workspaces/search_github_repos': 'long',
  // Usage reads scan every log.
  'usage/summary': 'long',
  'usage/get_provider_usage_overviews': 'long',
  'github/github_sidebar_prs': 'long',
  'marketplace/marketplace_catalog': 'long',
  'workflows/run_workflow': 'write',
  'auth/start_provider_login': 'write',
  'notes/edit_page': 'write',
  'notes/capture_note': 'write',
  'notes/create_page': 'write'
}

export function methodClass(method: string): MethodClass {
  return METHOD_CLASS[method] ?? 'read'
}

export function timeoutFor(method: string): number {
  return CLASS_TIMEOUT_MS[methodClass(method)]
}
