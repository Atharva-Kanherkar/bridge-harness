// One chat: its transcript as it streams, what waits on the person, and the
// message box.

import { chatName, harnessLabel } from '@bridge/shared'
import { Stack, useLocalSearchParams, useRouter } from 'expo-router'
import { useEffect, useRef } from 'react'
import { ActivityIndicator, StyleSheet, View } from 'react-native'
import { AskPanel } from '../../../../src/approvals/AskPanel'
import { Button } from '../../../../src/components/Button'
import { failureText } from '../../../../src/components/failure'
import { KeyboardScreen } from '../../../../src/components/KeyboardScreen'
import { Notice } from '../../../../src/components/Notice'
import { Screen } from '../../../../src/components/Screen'
import { Composer, type ComposerHandle } from '../../../../src/composer/Composer'
import { t } from '../../../../src/i18n'
import { useConnectionState, useHost, useHostState, useSessionFeed } from '../../../../src/services/hooks'
import { ConnectionBar } from '../../../../src/session/ConnectionBar'
import { Transcript } from '../../../../src/session/native-chat/Transcript'
import { turnRunning } from '../../../../src/session/turn'
import { space } from '../../../../src/theme'
import type { HostConnection } from '../../../../src/transport/connection/host-connection'

export default function ChatScreen() {
  const router = useRouter()
  const { hostId, sessionId } = useLocalSearchParams<{ hostId: string; sessionId: string }>()
  const host = useHost(hostId)
  if (!host) {
    return (
      <Screen>
        <Notice text={t('host.missing', 'This Mac is not paired with this iPhone.')} />
        <Button label={t('host.home', 'Back to Macs')} onPress={() => router.dismissTo('/')} />
      </Screen>
    )
  }
  return <Chat key={sessionId} hostId={hostId} sessionId={sessionId} connection={host.connection} />
}

function Chat(props: { hostId: string; sessionId: string; connection: HostConnection }) {
  const router = useRouter()
  const { hostId, sessionId, connection } = props
  const { feed, chat } = useSessionFeed(connection, sessionId)
  const link = useConnectionState(connection)
  const { state, readAt } = useHostState(connection)
  const composerRef = useRef<ComposerHandle>(null)
  const session = state?.sessions.find((candidate) => candidate.id === sessionId)
  const online = link.status === 'online'
  const turnActive = turnRunning(chat.turn, session, readAt)
  const starting = chat.sent.some((message) => message.status === 'sending' || message.status === 'sent')

  // The first message of a new chat can fail after this screen opened for it.
  const failed = chat.sent.find((message) => message.status === 'failed')
  useEffect(() => {
    if (failed) {
      composerRef.current?.putBack(failed, failureText(failed.error, t('composer.failed', 'Your message was not sent. Try again.')))
      feed.dismiss(failed.id)
    }
  }, [failed, feed])

  return (
    <KeyboardScreen
      footer={
        <>
          <AskPanel
            asks={chat.asks}
            online={online}
            onApproval={(eventId, decision, optionId) => feed.resolveApproval(eventId, decision, optionId)}
            onQuestion={(eventId, action, answers) => feed.resolveQuestion(eventId, action, answers)}
          />
          <Composer
            ref={composerRef}
            hostId={hostId}
            chatId={sessionId}
            online={online}
            turnActive={turnActive}
            placeholder={t('composer.placeholder', 'Message {{agent}}', {
              agent: session ? harnessLabel(session.harness) : t('composer.agent', 'the agent')
            })}
            onSend={(text, photos) =>
              feed.send(text, photos.map(({ base64Data, mediaType }) => ({ base64Data, mediaType })))
            }
            onStop={() => feed.interrupt()}
          />
        </>
      }
    >
      <Stack.Screen options={{ title: session ? chatName(session) : '' }} />
      <ConnectionBar state={link} onPress={() => router.push({ pathname: '/h/[hostId]/connection', params: { hostId } })} />
      {chat.phase === 'failed' ? (
        <View style={styles.message}>
          <Notice tone="destructive" text={failureText(chat.error, t('chat.failedToLoad', 'Couldn’t load this chat.'))} />
          <Button variant="secondary" label={t('host.tryAgain', 'Try again')} onPress={() => feed.retry()} />
        </View>
      ) : chat.phase === 'loading' && chat.rows.length === 0 && chat.sent.length === 0 ? (
        <View style={styles.message}>
          {online ? <ActivityIndicator accessibilityLabel={t('chat.loading', 'Loading chat')} /> : null}
        </View>
      ) : (
        <Transcript
          chat={chat}
          working={(turnActive || starting) && chat.asks.length === 0}
          turnActive={turnActive}
          onEarlier={() => void feed.loadEarlier()}
          onTakeBack={(message) => {
            composerRef.current?.putBack(message)
            feed.dismiss(message.id)
          }}
        />
      )}
    </KeyboardScreen>
  )
}

const styles = StyleSheet.create({
  message: { flex: 1, padding: space.lg, gap: space.lg, justifyContent: 'center' }
})
