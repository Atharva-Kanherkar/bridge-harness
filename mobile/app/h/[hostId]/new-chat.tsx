// A new chat: where it runs, on which model, and its first message. The Mac
// resolves everything else from its own defaults.

import { harnessLabel, type ChatModelChoice } from '@bridge/shared'
import { useQuery } from '@tanstack/react-query'
import { Stack, useLocalSearchParams, useRouter } from 'expo-router'
import { Check } from 'lucide-react-native'
import { useState } from 'react'
import { ScrollView, StyleSheet } from 'react-native'
import { Button } from '../../../src/components/Button'
import { Group } from '../../../src/components/Group'
import { KeyboardScreen } from '../../../src/components/KeyboardScreen'
import { Notice } from '../../../src/components/Notice'
import { Row } from '../../../src/components/Row'
import { Screen } from '../../../src/components/Screen'
import { Composer } from '../../../src/composer/Composer'
import type { Photo } from '../../../src/composer/photos'
import { NEW_CHAT } from '../../../src/drafts/draft-store'
import { t } from '../../../src/i18n'
import { hostKeys } from '../../../src/query/keys'
import { useConnectionState, useHost, useHostHealth, useHostState } from '../../../src/services/hooks'
import { projectChoices } from '../../../src/session/chat-list'
import { ConnectionBar } from '../../../src/session/ConnectionBar'
import { modelChoices, modelName } from '../../../src/session/models'
import { sessionFeed } from '../../../src/session/session-feed'
import { space, useTheme } from '../../../src/theme'
import type { HostEntry } from '../../../src/transport/hosts/host-registry'
import { MacApi } from '../../../src/transport/rpc/methods'

export default function NewChatScreen() {
  const router = useRouter()
  const { hostId } = useLocalSearchParams<{ hostId: string }>()
  const host = useHost(hostId)
  if (!host) {
    return (
      <Screen>
        <Notice text={t('host.missing', 'This Mac is not paired with this phone.')} />
        <Button label={t('host.home', 'Back to Macs')} onPress={() => router.dismissTo('/')} />
      </Screen>
    )
  }
  return <NewChat host={host} />
}

function NewChat(props: { host: HostEntry }) {
  const router = useRouter()
  const { host } = props
  const link = useConnectionState(host.connection)
  const online = link.status === 'online'
  const { state } = useHostState(host.connection)
  const health = useHostHealth(host, online)
  const [workspaceId, setWorkspaceId] = useState<string | null>(null)
  const [model, setModel] = useState<ChatModelChoice | null>(null)
  const [picking, setPicking] = useState<'project' | 'model' | null>(null)
  const defaults = useQuery({
    queryKey: hostKeys.chatSettings(host.hostId, workspaceId),
    queryFn: () => new MacApi(host.connection).chatSettings(workspaceId, { model: null }),
    enabled: online
  })

  const projects = state ? projectChoices(state) : []
  const adapters = health.data?.adapters ?? []
  const project = projects.find((choice) => choice.workspaceId === workspaceId)
  const shownModel = model ?? defaults.data?.model
  const noProject = t('chats.noProject', 'No project')

  const start = async (text: string, photos: readonly Photo[]): Promise<void> => {
    const created = await new MacApi(host.connection).createChat(workspaceId, { model })
    // The chat exists now: its screen opens at once and shows the message on
    // its way, rather than this one waiting out the agent's start.
    void sessionFeed(host.connection, created.id).sendFirst(
      text,
      photos.map(({ base64Data, mediaType }) => ({ base64Data, mediaType }))
    )
    router.replace({ pathname: '/h/[hostId]/chat/[sessionId]', params: { hostId: host.hostId, sessionId: created.id } })
  }

  return (
    <KeyboardScreen
      footer={
        <Composer
          hostId={host.hostId}
          chatId={NEW_CHAT}
          online={online}
          turnActive={false}
          placeholder={t('newChat.placeholder', 'What should the agent do?')}
          onSend={start}
        />
      }
    >
      <Stack.Screen options={{ title: t('chats.new', 'New chat') }} />
      <ConnectionBar
        state={link}
        onPress={() => router.push({ pathname: '/h/[hostId]/connection', params: { hostId: host.hostId } })}
      />
      <ScrollView contentContainerStyle={styles.body} keyboardShouldPersistTaps="handled">
        <Group>
          <Row
            title={t('newChat.project', 'Project')}
            subtitle={project?.name ?? noProject}
            onPress={() => setPicking(picking === 'project' ? null : 'project')}
          />
          <Row
            title={t('newChat.model', 'Model')}
            subtitle={
              shownModel
                ? `${harnessLabel(shownModel.harness)} · ${modelName(adapters, shownModel)}`
                : t('newChat.defaultModel', 'Your Mac’s default')
            }
            onPress={() => setPicking(picking === 'model' ? null : 'model')}
          />
        </Group>
        {picking === 'project' ? (
          <Group title={t('newChat.project', 'Project')}>
            {[{ workspaceId: null, name: noProject }, ...projects].map((choice) => (
              <Choice
                key={choice.workspaceId ?? ''}
                label={choice.name}
                on={choice.workspaceId === workspaceId}
                onPress={() => {
                  setWorkspaceId(choice.workspaceId)
                  setPicking(null)
                }}
              />
            ))}
          </Group>
        ) : null}
        {picking === 'model'
          ? modelChoices(adapters).map((group) => (
              <Group key={group.harness} title={group.label}>
                {group.models.map((choice) => (
                  <Choice
                    key={choice.model}
                    label={choice.label}
                    on={shownModel?.harness === group.harness && shownModel.model === choice.model}
                    onPress={() => {
                      setModel({ harness: group.harness, model: choice.model })
                      setPicking(null)
                    }}
                  />
                ))}
              </Group>
            ))
          : null}
      </ScrollView>
    </KeyboardScreen>
  )
}

function Choice(props: { label: string; on: boolean; onPress: () => void }) {
  const { colors } = useTheme()
  return (
    <Row
      title={props.label}
      chevron={false}
      trailing={props.on ? <Check size={18} color={colors.foreground} accessibilityLabel={t('newChat.chosen', 'Chosen')} /> : null}
      onPress={props.onPress}
    />
  )
}

const styles = StyleSheet.create({
  body: { padding: space.lg, gap: space.xl }
})
