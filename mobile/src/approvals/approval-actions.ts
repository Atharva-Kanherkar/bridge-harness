// What a person can answer to an open approval or permission.

import { offeredPermissionActions, type ApprovalDecision, type ConversationItem } from '@bridge/shared'
import { t } from '../i18n'

export type Action = { key: string; decision: ApprovalDecision; optionId?: string; label: string }

/** Only what the Mac offers: a permission names its own; Bridge's approvals have fixed ones. */
export function actionsFor(item: ConversationItem): Action[] {
  if (item.type === 'permission') {
    return offeredPermissionActions(item.data).map((action) => ({
      key: `${action.optionId ?? ''}:${action.decision}`,
      decision: action.decision,
      label: action.label,
      ...(action.optionId === undefined ? {} : { optionId: action.optionId })
    }))
  }
  const once: Action = { key: 'accept', decision: 'accept', label: t('ask.allowOnce', 'Allow once') }
  const always: Action = { key: 'session', decision: 'acceptForSession', label: t('ask.allowSession', 'Allow for session') }
  const decline: Action = { key: 'decline', decision: 'decline', label: t('ask.decline', 'Decline') }
  // A worker's write scope is granted for the turn; there is no wider grant to offer.
  return item.data['approvalType'] === 'delegation_path_scope' ? [once, decline] : [once, always, decline]
}
