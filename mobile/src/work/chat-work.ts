// Where a chat's work lives: the checkout it writes in, whether it has the
// Changes screen, and whether it may commit, push and open pull requests.
// A worker reports to its orchestrator and does none of those itself.

import type { BridgeState, Session, Workspace } from '@bridge/shared'

export type ChatWork = {
  workspace: Workspace | undefined
  /** A folder to read: the Changes screen applies. */
  hasRepo: boolean
  /** Commit, Push and Open pull request are offered. */
  gitActions: boolean
}

export function chatWork(session: Session | undefined, state: Pick<BridgeState, 'workspaces'> | null | undefined): ChatWork {
  const workspace = session?.workspaceId ? state?.workspaces.find((candidate) => candidate.id === session.workspaceId) : undefined
  const hasRepo = Boolean(workspace?.path)
  return { workspace, hasRepo, gitActions: hasRepo && !session?.parentSessionId && session?.kind !== 'worker' }
}
