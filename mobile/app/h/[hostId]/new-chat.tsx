// A new chat: where it runs, on which model, and its first message. What is
// not picked under the message box is the Mac's own default.

import { INCOGNITO_TEXT, harnessKeepsLine } from '@bridge/shared'
import { Stack, useLocalSearchParams, useRouter } from 'expo-router'
import { HatGlasses } from 'lucide-react-native'
import { useState } from 'react'
import { StyleSheet, View } from 'react-native'
import { AppText } from '../../../src/components/AppText'
import { Button } from '../../../src/components/Button'
import { HeaderButton } from '../../../src/components/HeaderButton'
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
import { MacApi, type NewChatChoice } from '../../../src/transport/rpc/methods'
import { space, useTheme } from '../../../src/theme'

export default function NewChatScreen() {
  const router = useRouter()
  const { hostId, workspaceId } = useLocalSearchParams<{ hostId: string; workspaceId?: string }>()
  const host = useHost(hostId)
  if (!host) {
    return (
      <Screen>
        <Notice text={t('host.missing', 'This Mac is not paired with this phone.')} />
        <Button label={t('host.home', 'Back to Macs')} onPress={() => router.dismissTo('/')} />
      </Screen>
    )
  }
  return <NewChat host={host} workspaceId={workspaceId ?? null} />
}

function NewChat(props: { host: HostEntry; workspaceId: string | null }) {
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
    initialWorkspaceId: props.workspaceId,
    onRefreshModels: async () => {
      await new MacApi(host.connection).refreshModels()
      await health.refetch()
    }
  })

  const { colors } = useTheme()
  const [incognito, setIncognito] = useState(false)
  // An incognito chat is a plain direct chat outside any project, as on the Mac: no Run mode, no agent.
  const choice: NewChatChoice = incognito
    ? { ...controls.choice, target: { kind: 'direct' }, autoMode: false, createWorktree: false, incognito: true }
    : controls.choice
  const harness = choice.model?.harness ?? 'claude'

  const start = async (text: string, photos: readonly Photo[]): Promise<void> => {
    const api = new MacApi(host.connection)
    const created = await api.createChat(incognito ? null : controls.workspaceId, choice)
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
          {incognito ? null : controls.strip}
        </>
      }
    >
      <Stack.Screen
        options={{
          title: incognito ? t('incognito.title', INCOGNITO_TEXT.title) : t('chats.new', 'New chat'),
          headerRight: () => (
            <HeaderButton
              icon={HatGlasses}
              on={incognito}
              label={incognito ? t('incognito.leave', INCOGNITO_TEXT.leave) : t('incognito.start', 'Incognito chat')}
              onPress={() => setIncognito((on) => !on)}
            />
          )
        }}
      />
      <ConnectionBar
        state={link}
        onPress={() => router.push({ pathname: '/h/[hostId]/connection', params: { hostId: host.hostId } })}
      />
      <View style={styles.body}>
        {incognito ? (
          <View style={styles.intro}>
            <View style={[styles.mark, { borderColor: colors.border, backgroundColor: colors.muted }]}>
              <HatGlasses size={20} color={colors.foreground} />
            </View>
            <AppText variant="heading" style={styles.center}>
              {t('incognito.title', INCOGNITO_TEXT.title)}
            </AppText>
            <AppText tone="muted" style={styles.center}>
              {`${t('incognito.intro', INCOGNITO_TEXT.intro)} ${harnessKeepsLine(harness)}`}
            </AppText>
            <Button variant="secondary" label={t('incognito.leave', INCOGNITO_TEXT.leave)} onPress={() => setIncognito(false)} />
          </View>
        ) : null}
      </View>
    </KeyboardScreen>
  )
}

const styles = StyleSheet.create({
  body: { flex: 1, justifyContent: 'center', padding: space.xl },
  intro: { alignItems: 'center', gap: space.md },
  mark: { width: 40, height: 40, borderRadius: 20, borderWidth: StyleSheet.hairlineWidth, alignItems: 'center', justifyContent: 'center' },
  center: { textAlign: 'center' }
})
