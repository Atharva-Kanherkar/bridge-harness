// The Options of a chat: its tools, its agent and mode before it starts, and
// what a message does while the agent is still answering.

import {
  CHAT_RUN_MODE_TEXT,
  SESSION_MODE_TEXT,
  settingSourceLabel,
  type ActiveTurnInput,
  type ChatAgent,
  type ChatRunMode
} from '@bridge/shared'
import { Group } from '../../components/Group'
import { Row } from '../../components/Row'
import { t } from '../../i18n'
import { Note, Pick } from './parts'
import { Sheet } from './Sheet'

export type SessionMode = 'direct' | 'orchestrator'

export function OptionsSheet(props: {
  visible: boolean
  onClose: () => void
  /** The Tools row's words; absent when the chat's harness lists no tools. */
  toolsStatus?: string | undefined
  onTools: () => void
  /** Only before the first message: a started chat keeps its agent and mode. */
  agents?: { list: readonly ChatAgent[]; selected: string | null; onSelect: (agentId: string | null) => void } | undefined
  mode?:
    | { session: SessionMode; run: ChatRunMode; onSession: (mode: SessionMode) => void; onRun: (mode: ChatRunMode) => void }
    | undefined
  activeTurnInput: ActiveTurnInput | undefined
  onActiveTurnInput: (input: ActiveTurnInput) => void
  sources?: Record<string, string> | undefined
  problem?: string | null | undefined
}) {
  const steer: { value: ActiveTurnInput; label: string }[] = [
    { value: 'steer', label: t('options.steer', 'Steer') },
    { value: 'queue', label: t('options.queue', 'Queue') }
  ]
  return (
    <Sheet title={t('options.title', 'Options')} visible={props.visible} onClose={props.onClose}>
      {props.problem ? <Note tone="destructive" text={props.problem} /> : null}
      {props.toolsStatus !== undefined ? (
        <Group>
          <Row title={t('options.tools', 'Tools')} subtitle={props.toolsStatus} onPress={props.onTools} />
        </Group>
      ) : null}
      {props.mode ? (
        <Group title={t('options.chatMode', 'Chat mode')}>
          {SESSION_MODE_TEXT.map((item) => (
            <Pick
              key={item.id}
              label={item.label}
              detail={item.description}
              on={props.mode?.session === item.id}
              onPress={() => props.mode?.onSession(item.id as SessionMode)}
            />
          ))}
        </Group>
      ) : null}
      {props.mode ? (
        <Group title={t('options.runMode', 'Run mode')}>
          {CHAT_RUN_MODE_TEXT.map((item) => (
            <Pick
              key={item.id}
              label={item.label}
              detail={item.description}
              on={props.mode?.run === item.id}
              onPress={() => props.mode?.onRun(item.id)}
            />
          ))}
        </Group>
      ) : null}
      {props.agents ? (
        <Group title={t('options.agent', 'Agent')}>
          {[null, ...props.agents.list].map((agent) => (
            <Pick
              key={agent?.id ?? 'none'}
              label={agent?.name ?? t('options.noAgent', 'No agent')}
              detail={agent?.description ?? undefined}
              on={(agent?.id ?? null) === props.agents?.selected}
              onPress={() => props.agents?.onSelect(agent?.id ?? null)}
            />
          ))}
        </Group>
      ) : null}
      <Group
        title={t('options.whileRunning', 'Chat input while running')}
        {...(props.sources
          ? {
              footer: t('options.sources', 'Model: {{model}} · Access: {{access}}', {
                model: settingSourceLabel(props.sources.model),
                access: settingSourceLabel(props.sources.access)
              })
            }
          : {})}
      >
        {steer.map((option) => (
          <Pick
            key={option.value}
            label={option.label}
            on={(props.activeTurnInput ?? 'steer') === option.value}
            disabled={props.activeTurnInput === undefined}
            onPress={() => props.onActiveTurnInput(option.value)}
          />
        ))}
      </Group>
    </Sheet>
  )
}
