// Filter and group chats: the desktop's Status, Agent, Group by and Sort by
// panels as one sheet.

import { CHAT_GROUP_BY_LABELS, CHAT_SORT_BY_LABELS, CHAT_STATUS_LABELS, DEFAULT_CHAT_VIEW, type ChatSortBy, type ChatStatusFilter, type ChatView } from '@bridge/shared'
import { Group } from '../components/Group'
import { Button } from '../components/Button'
import { Pick } from '../composer/controls/parts'
import { Sheet } from '../composer/controls/Sheet'
import { t } from '../i18n'
import { PHONE_GROUPINGS } from './chat-view'

const STATUSES = Object.keys(CHAT_STATUS_LABELS) as ChatStatusFilter[]
const SORTS = Object.keys(CHAT_SORT_BY_LABELS) as ChatSortBy[]

export function FilterSheet(props: {
  visible: boolean
  view: ChatView
  /** Agents with a chat on this Mac. */
  agents: readonly { id: string; label: string }[]
  onChange: (view: ChatView) => void
  onClose: () => void
}) {
  const { view, onChange } = props
  const narrowing = view.status !== 'all' || view.agent !== 'all'
  const changed = narrowing || view.groupBy !== DEFAULT_CHAT_VIEW.groupBy || view.sortBy !== DEFAULT_CHAT_VIEW.sortBy
  return (
    <Sheet title={t('filter.title', 'Filter and group chats')} visible={props.visible} onClose={props.onClose}>
      <Group title={t('filter.status', 'Status')}>
        {STATUSES.map((status) => (
          <Pick key={status} label={CHAT_STATUS_LABELS[status]} on={view.status === status} onPress={() => onChange({ ...view, status })} />
        ))}
      </Group>
      <Group title={t('filter.agent', 'Agent')}>
        {[{ id: 'all', label: t('filter.all', 'All') }, ...props.agents].map((agent) => (
          <Pick key={agent.id} label={agent.label} on={view.agent === agent.id} onPress={() => onChange({ ...view, agent: agent.id })} />
        ))}
      </Group>
      <Group title={t('filter.groupBy', 'Group by')}>
        {PHONE_GROUPINGS.map((groupBy) => (
          <Pick key={groupBy} label={CHAT_GROUP_BY_LABELS[groupBy]} on={view.groupBy === groupBy} onPress={() => onChange({ ...view, groupBy })} />
        ))}
      </Group>
      <Group title={t('filter.sortBy', 'Sort by')} footer={t('filter.manual', 'Manual is the order you dragged chats into on your Mac.')}>
        {SORTS.map((sortBy) => (
          <Pick key={sortBy} label={CHAT_SORT_BY_LABELS[sortBy]} on={view.sortBy === sortBy} onPress={() => onChange({ ...view, sortBy })} />
        ))}
      </Group>
      {changed ? <Button variant="secondary" label={t('filter.reset', 'Reset')} onPress={() => onChange(DEFAULT_CHAT_VIEW)} /> : null}
    </Sheet>
  )
}
