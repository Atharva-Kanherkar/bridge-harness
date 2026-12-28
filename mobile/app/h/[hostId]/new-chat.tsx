// A new chat: where it runs, on which model, and its first message. What is
// not picked under the message box is the Mac's own default.

import { Stack, useLocalSearchParams, useRouter } from 'expo-router'
import { StyleSheet, View } from 'react-native'
import { Button } from '../../../src/components/Button'
import { KeyboardScreen } from '../../../src/components/KeyboardScreen'
import { Notice } from '../../../src/components/Notice'
import { Screen } from '../../../src/components/Screen'
import { Composer } from '../../../src/composer/Composer'
import { useNewChatControls } from '../../../src/composer/controls/NewChatControls'
import type { Photo } from '../../../src/composer/photos'
import { NEW_CHAT } from '../../../src/drafts/draft-store'
import { t } from '../../../src/i18n'
import { modelFavorites } from '../../../src/services'
import { useConnectionState, useHost, useHostHealth, useHostState } from '../../../src/services/hooks'
import { adapterDescriptors } from '../../../src/session/adapters'
import { ConnectionBar } from '../../../src/session/ConnectionBar'
import { sessionFeed } from '../../../src/session/session-feed'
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
  const controls = useNewChatControls({
    hostId: host.hostId,
    caller: host.connection,
    state,
    adapters: adapterDescriptors(health.data),
    online,
    favorites: modelFavorites,
    onRefreshModels: async () => {
      await new MacApi(host.connection).refreshModels()
      await health.refetch()
    }
  })

  const start = async (text: string, photos: readonly Photo[]): Promise<void> => {
    const api = new MacApi(host.connection)
    const created = await api.createChat(controls.workspaceId, controls.choice)
    if (controls.speed) {
      // Speed is not a chat default: the chat takes it once it exists.
      await api.updateChatModel(created.id, { harness: created.harness, model: created.model ?? null, speed: controls.speed }).catch(() => undefined)
    }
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
        <>
          <Composer
            hostId={host.hostId}
            chatId={NEW_CHAT}
            online={online}
            turnActive={false}
            placeholder={t('newChat.placeholder', 'What should the agent do?')}
            onSend={start}
            accessory={controls.accessory}
          />
          {controls.strip}
        </>
      }
    >
      <Stack.Screen options={{ title: t('chats.new', 'New chat') }} />
      <ConnectionBar
        state={link}
        onPress={() => router.push({ pathname: '/h/[hostId]/connection', params: { hostId: host.hostId } })}
      />
      <View style={styles.body} />
    </KeyboardScreen>
  )
}

const styles = StyleSheet.create({
  body: { flex: 1 }
})
