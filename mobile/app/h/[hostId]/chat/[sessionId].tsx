// One chat: its transcript as it streams, what waits on the person, and the
// message box.

import { attachmentUris, chatName, harnessLabel, isWorkerSession, parseReplyPrompt, type ConversationItem, type ReplyTarget } from '@bridge/shared'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Stack, useLocalSearchParams, useRouter } from 'expo-router'
import { FileDiff, MoreHorizontal } from 'lucide-react-native'
import { useEffect, useMemo, useRef, useState } from 'react'
import { ActivityIndicator, Alert, StyleSheet, View } from 'react-native'
import { AskPanel } from '../../../../src/approvals/AskPanel'
import { BranchesSheet } from '../../../../src/chat-actions/BranchesSheet'
import { useChatMenu } from '../../../../src/chat-actions/ChatMenu'
import { IncognitoNotice } from '../../../../src/chat-actions/IncognitoNotice'
import { MemoryChip } from '../../../../src/chat-actions/MemoryChip'
import { usePins } from '../../../../src/chat-actions/pins'
import { SearchSheet } from '../../../../src/chat-actions/SearchSheet'
import { Button } from '../../../../src/components/Button'
import { HeaderButton } from '../../../../src/components/HeaderButton'
import { failureText } from '../../../../src/components/failure'
import { KeyboardScreen } from '../../../../src/components/KeyboardScreen'
import { Notice } from '../../../../src/components/Notice'
import { Screen } from '../../../../src/components/Screen'
import { Composer, type ComposerHandle } from '../../../../src/composer/Composer'
import { useOpenChatControls } from '../../../../src/composer/controls/OpenChatControls'
import { useChatInput } from '../../../../src/composer/input/chat-input'
import { QueuedNotice } from '../../../../src/composer/QueuedNotice'
import { LimitBanner } from '../../../../src/places/usage/LimitBanner'
import { SteerComposer, steerState } from '../../../../src/composer/SteerComposer'
import { t } from '../../../../src/i18n'
import { modelFavorites } from '../../../../src/services'
import { hostKeys } from '../../../../src/query/keys'
import { useChatSession, useConnectionState, useHost, useHostHealth, useHostState, useNow, useSessionFeed } from '../../../../src/services/hooks'
import { ConnectionBar } from '../../../../src/session/ConnectionBar'
import { ForkSheet } from '../../../../src/session/native-chat/ForkSheet'
import { Transcript, type TranscriptHandle } from '../../../../src/session/native-chat/Transcript'
import { turnRunning } from '../../../../src/session/turn'
import { space } from '../../../../src/theme'
import type { HostEntry } from '../../../../src/transport/hosts/host-registry'
import { MacApi } from '../../../../src/transport/rpc/methods'
import { adapterDescriptors } from '../../../../src/session/adapters'
import { chatWork } from '../../../../src/work/chat-work'
import { useTurnEnds } from '../../../../src/work/turn-ends'

export default function ChatScreen() {
  const router = useRouter()
  const { hostId, sessionId, archived } = useLocalSearchParams<{ hostId: string; sessionId: string; archived?: string }>()
  const host = useHost(hostId)
  if (!host) {
    return (
      <Screen>
        <Notice text={t('host.missing', 'This Mac is not paired with this phone.')} />
        <Button label={t('host.home', 'Back to Macs')} onPress={() => router.dismissTo('/')} />
      </Screen>
    )
  }
  return <Chat key={sessionId} host={host} sessionId={sessionId} archived={archived === '1'} />
}

function Chat(props: { host: HostEntry; sessionId: string; archived: boolean }) {
  const router = useRouter()
  const { host, sessionId } = props
  const { hostId, connection } = host
  const { feed, chat } = useSessionFeed(connection, sessionId)
  const link = useConnectionState(connection)
  const { state, readAt } = useHostState(connection)
  const composerRef = useRef<ComposerHandle>(null)
  const transcriptRef = useRef<TranscriptHandle>(null)
  // An archived chat is read by its own screen state until it is back in the list.
  const session = useChatSession(hostId, connection, sessionId, !props.archived)
  const online = link.status === 'online'
  const api = useMemo(() => new MacApi(connection), [connection])
  const now = useNow(true, 60_000)
  // Opened from Archived chats or a search hit: read it here until it is back in the list.
  const [unarchived, setUnarchived] = useState(false)
  const shelved = props.archived && !unarchived && !session
  const [searching, setSearching] = useState(false)
  const [branching, setBranching] = useState(false)
  const pins = usePins(hostId, connection, online)
  const menu = useChatMenu({
    hostId,
    connection,
    online,
    pins,
    inChat: {
      branches: chat.branches.length,
      onSearch: () => setSearching(true),
      onBranches: () => setBranching(true),
      onGone: () => router.back()
    }
  })
  const audit = useQuery({
    queryKey: hostKeys.packetAudit(hostId, sessionId),
    queryFn: () => api.packetAudit(sessionId),
    enabled: online && Boolean(session) && !session?.incognito
  })
  const turnActive = turnRunning(chat.turn, session, readAt)
  const work = chatWork(session, state)
  const turnEnds = useTurnEnds(chat, session, turnActive, now)
  const openChanges = work.hasRepo ? () => router.push({ pathname: '/h/[hostId]/changes/[sessionId]', params: { hostId, sessionId } }) : undefined
  const queryClient = useQueryClient()
  useEffect(
    () =>
      connection.streams.add({
        method: 'github/session_prs_changed',
        onEvent: (params) => {
          if ((params as { sessionId?: unknown } | null)?.sessionId === sessionId) {
            void queryClient.invalidateQueries({ queryKey: hostKeys.pullRequests(hostId, sessionId) })
          }
        }
      }),
    [connection, queryClient, hostId, sessionId]
  )
  const starting = chat.sent.some((message) => message.status === 'sending' || message.status === 'sent')
  const health = useHostHealth(host, online)
  const adapters = adapterDescriptors(health.data)
  const controls = useOpenChatControls({
    hostId,
    caller: connection,
    session,
    state,
    adapters,
    online,
    turnActive,
    background: chat.background,
    favorites: modelFavorites,
    onDraft: (text) => composerRef.current?.draft(text),
    onRefreshModels: async () => {
      await new MacApi(connection).refreshModels()
      await health.refetch()
    }
  })

  const input = useChatInput({
    hostId,
    connection,
    sessionId,
    session,
    state,
    chat,
    feed,
    online,
    turnActive,
    adapters,
    activeTurnInput: controls.activeTurnInput,
    steerNote: controls.steerNote,
    onAside: (aside) => router.push({ pathname: '/h/[hostId]/chat/[sessionId]', params: { hostId, sessionId: aside } })
  })

  const worker = isWorkerSession(session)
  const [forkAt, setForkAt] = useState<string | null>(null)
  const { answer } = input
  const actions = {
    ...input.actions,
    // An incognito chat keeps its words to itself, and a side chat cannot open one of its own.
    ...(session && !session.incognito
      ? {
          onAskAside: (quoted: string) => {
            input.aside(quoted, []).catch((error: unknown) => Alert.alert(failureText(error, t('aside.failed', 'Couldn’t open the side chat.'))))
          }
        }
      : {}),
    onCite: (target: ReplyTarget) => {
      answer(target)
      composerRef.current?.focus()
    },
    onEdit: (prompt: { text: string; data: Record<string, unknown> }) => {
      // A failed reply comes back as its words and its target, not the raw quote.
      // The phone answers one passage at a time, so a message that cites several,
      // sent from the Mac, keeps its raw text and loses none of them.
      const reply = parseReplyPrompt(prompt.text.trim())
      const target = reply?.targets.length === 1 ? reply.targets[0] : undefined
      composerRef.current?.edit(reply && target ? reply.text : prompt.text.trim(), attachmentUris(prompt.data))
      if (target) {
        answer(target)
      }
    },
    // A worker is steered, not forked: the desktop leaves the action off its rows too.
    ...(worker
      ? {}
      : {
          onFork: (item: ConversationItem) => {
            void feed.entryOf(item).then(
              (entryId) =>
                entryId
                  ? setForkAt(entryId)
                  : Alert.alert(t('fork.notStored', 'This message is not stored on your Mac yet. Try again in a moment.')),
              (error: unknown) => Alert.alert(failureText(error, t('fork.failed', 'Couldn’t fork the chat.')))
            )
          }
        }),
    onOpenWorker: (child: string) => router.push({ pathname: '/h/[hostId]/chat/[sessionId]', params: { hostId, sessionId: child } })
  }

  const asks = (
    <AskPanel
      asks={chat.asks}
      online={online}
      onApproval={(eventId, decision, optionId) => feed.resolveApproval(eventId, decision, optionId)}
      onQuestion={(eventId, action, answers) => feed.resolveQuestion(eventId, action, answers)}
    />
  )

  // The first message of a new chat can fail after this screen opened for it.
  const failed = chat.sent.find((message) => message.status === 'failed')
  useEffect(() => {
    if (failed) {
      composerRef.current?.putBack(failed, failureText(failed.error, t('composer.failed', 'Your message was not sent. Try again.')))
      feed.dismiss(failed.id)
    }
  }, [failed, feed, composerRef])

  return (
    <KeyboardScreen
      footer={
        shelved ? (
          <View style={styles.shelved}>
            <Notice text={t('archived.reading', 'This chat is archived. Unarchive it to send a message.')} />
            <Button
              variant="secondary"
              label={t('archived.unarchive', 'Unarchive')}
              disabled={!online}
              onPress={() => {
                api.unarchiveChat(sessionId).then(
                  () => setUnarchived(true),
                  (error: unknown) => Alert.alert(failureText(error, t('archived.unarchiveFailed', 'Couldn’t unarchive the chat.')))
                )
              }}
            />
          </View>
        ) : worker ? (
          <>
            {asks}
            <SteerComposer
              state={steerState(session?.status, chat.worker)}
              online={online}
              onSteer={async (text) => {
                await new MacApi(connection).submit(sessionId, text, [])
              }}
            />
          </>
        ) : (
          <>
            {controls.shelf}
            <LimitBanner key={session?.status ?? ''} api={api} sessionId={sessionId} online={online} adapters={adapters} />
            <QueuedNotice count={input.queued} turnActive={turnActive} online={online} onDeliver={input.deliver} />
            {asks}
            <Composer
              ref={composerRef}
              hostId={hostId}
              chatId={sessionId}
              online={online}
              turnActive={turnActive}
              placeholder={t('composer.placeholder', 'Message {{agent}}', {
                agent: session ? harnessLabel(session.harness) : t('composer.agent', 'the agent')
              })}
              onSend={input.send}
              onStop={() => feed.interrupt()}
              accessory={controls.accessory}
              extras={input.extras}
            />
            {controls.strip}
          </>
        )
      }
    >
      <Stack.Screen
        options={{
          title: session ? chatName(session) : '',
          headerRight: () =>
            session ? (
              <View style={styles.header}>
                {openChanges ? <HeaderButton icon={FileDiff} label={t('changes.open', 'Changes')} onPress={openChanges} /> : null}
                <HeaderButton icon={MoreHorizontal} label={t('chatMenu.title', 'Chat actions')} onPress={() => menu.open(session)} />
              </View>
            ) : null
        }}
      />
      {menu.element}
      {searching ? (
        <SearchSheet
          sessionId={sessionId}
          api={api}
          now={now}
          onJump={(entryId) => transcriptRef.current?.reveal(entryId) ?? false}
          onClose={() => setSearching(false)}
        />
      ) : null}
      {branching ? (
        <BranchesSheet branches={chat.branches} now={now} online={online} onSwitch={(entryId) => feed.activate(entryId)} onClose={() => setBranching(false)} />
      ) : null}
      <ForkSheet
        visible={forkAt !== null}
        chatName={session ? chatName(session) : t('fork.thisChat', 'this chat')}
        online={online}
        onClose={() => setForkAt(null)}
        onFork={async (title, worktree) => {
          if (!forkAt) {
            return
          }
          const fork = await new MacApi(connection).fork(sessionId, forkAt, title, worktree)
          setForkAt(null)
          router.replace({ pathname: '/h/[hostId]/chat/[sessionId]', params: { hostId, sessionId: fork } })
        }}
      />
      <ConnectionBar state={link} onPress={() => router.push({ pathname: '/h/[hostId]/connection', params: { hostId } })} />
      {session?.incognito ? <IncognitoNotice harness={session.harness} onEnd={() => menu.archive(session)} /> : null}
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
          ref={transcriptRef}
          leading={<MemoryChip audit={audit.data} />}
          chat={chat}
          turnEnds={turnEnds}
          onReview={openChanges}
          working={(turnActive || starting) && chat.asks.length === 0}
          turnActive={turnActive}
          delivery={input.delivery}
          actions={actions}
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
  message: { flex: 1, padding: space.lg, gap: space.lg, justifyContent: 'center' },
  shelved: { padding: space.lg, gap: space.md },
  header: { flexDirection: 'row', alignItems: 'center', gap: space.sm }
})
