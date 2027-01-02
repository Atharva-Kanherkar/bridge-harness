// One Mac: its chats by project, live, with the pinned ones on top. Hold a
// chat for its actions; search finds chats by what was said in them.

import { Stack, useLocalSearchParams, useRouter } from 'expo-router'
import { agentOptions } from '@bridge/shared'
import { HatGlasses, Laptop, LayoutGrid, SlidersHorizontal, SquarePen } from 'lucide-react-native'
import { useMemo, useState } from 'react'
import { ActivityIndicator, Platform, Pressable, SectionList, StyleSheet, View } from 'react-native'
import { useChatMenu } from '../../../src/chat-actions/ChatMenu'
import { ChatSearchField, ChatSearchResults, searching } from '../../../src/chat-actions/ChatSearch'
import { usePins } from '../../../src/chat-actions/pins'
import { useChatView } from '../../../src/chat-list/chat-view'
import { FilterSheet } from '../../../src/chat-list/FilterSheet'
import { AppText } from '../../../src/components/AppText'
import { Button } from '../../../src/components/Button'
import { failureText } from '../../../src/components/failure'
import { HeaderButton } from '../../../src/components/HeaderButton'
import { Notice } from '../../../src/components/Notice'
import { Screen } from '../../../src/components/Screen'
import { TextButton } from '../../../src/components/TextButton'
import { t } from '../../../src/i18n'
import { chatViews } from '../../../src/services'
import { useConnectionState, useHost, useHostState, useNow } from '../../../src/services/hooks'
import { chatSections, narrowing, olderChatCount, type ChatRow } from '../../../src/session/chat-list'
import { ChatStatusChip } from '../../../src/session/ChatStatusChip'
import { ConnectionBar } from '../../../src/session/ConnectionBar'
import { hostState } from '../../../src/session/host-state'
import { space, useTheme } from '../../../src/theme'
import type { HostEntry } from '../../../src/transport/hosts/host-registry'
import { MacApi } from '../../../src/transport/rpc/methods'

export default function HostScreen() {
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
  return <HostChats host={host} />
}

function HostChats(props: { host: HostEntry }) {
  const router = useRouter()
  const { colors } = useTheme()
  const { host } = props
  const { hostId } = host
  const connection = useConnectionState(host.connection)
  const { state, window, error } = useHostState(host.connection)
  const older = olderChatCount(window)
  const now = useNow(true, 60_000)
  const online = connection.status === 'online'
  const pins = usePins(hostId, host.connection, online)
  const menu = useChatMenu({ hostId, connection: host.connection, online, pins })
  const api = useMemo(() => new MacApi(host.connection), [host.connection])
  const [query, setQuery] = useState('')
  const [view, setView] = useChatView(chatViews)
  const [filtering, setFiltering] = useState(false)
  const looking = searching(query)
  const sections = useMemo(
    () =>
      state && !looking ? chatSections(state, now, pins.pinned, view, pins.order).map((section) => ({ ...section, data: section.chats })) : [],
    [state, now, pins.pinned, pins.order, view, looking]
  )
  const agents = useMemo(() => (state ? agentOptions(state.sessions) : []), [state])
  const narrowed = narrowing(view)

  const openConnection = (): void => router.push({ pathname: '/h/[hostId]/connection', params: { hostId } })
  const newChat = (): void => router.push({ pathname: '/h/[hostId]/new-chat', params: { hostId } })
  const openChat = (sessionId: string, archived = false): void =>
    router.push({ pathname: '/h/[hostId]/chat/[sessionId]', params: archived ? { hostId, sessionId, archived: '1' } : { hostId, sessionId } })

  return (
    <Screen scroll={false}>
      <Stack.Screen
        options={{
          title: host.macName,
          headerRight: () => (
            <View style={styles.header}>
              <HeaderButton icon={Laptop} label={t('host.connection', 'Connection')} onPress={openConnection} />
              <HeaderButton icon={LayoutGrid} label={t('more.title', 'More')} onPress={() => router.push({ pathname: '/h/[hostId]/more', params: { hostId } })} />
              <HeaderButton icon={SquarePen} label={t('chats.new', 'New chat')} onPress={newChat} />
            </View>
          )
        }}
      />
      <SectionList
        sections={sections}
        keyExtractor={(chat) => chat.id}
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        // In the list, so it sits below the header wherever iOS puts the list.
        ListHeaderComponent={
          <>
            <ConnectionBar state={connection} onPress={openConnection} />
            {state ? (
              <View style={styles.search}>
                <View style={styles.searchField}>
                  <ChatSearchField query={query} onQuery={setQuery} />
                </View>
                <HeaderButton
                  icon={SlidersHorizontal}
                  label={t('filter.title', 'Filter and group chats')}
                  on={narrowed}
                  onPress={() => setFiltering(true)}
                />
              </View>
            ) : null}
            {narrowed && !looking ? (
              <View style={styles.narrowed}>
                <AppText variant="caption" tone="muted">
                  {t('filter.showing', 'Some chats are hidden by a filter.')}
                </AppText>
                <TextButton label={t('filter.showAll', 'Show all')} onPress={() => setView({ ...view, status: 'all', agent: 'all' })} />
              </View>
            ) : null}
          </>
        }
        contentContainerStyle={styles.list}
        stickySectionHeadersEnabled={false}
        renderSectionHeader={({ section }) =>
          !section.pinned && section.key !== '' && !section.title ? null : (
          <AppText variant="section" tone="muted" style={styles.project} numberOfLines={1}>
            {section.pinned ? t('chats.pinned', 'Pinned') : section.key === '' ? t('chats.noProject', 'No project') : section.title}
          </AppText>
          )
        }
        renderItem={({ item }) => (
          <ChatListRow
            chat={item}
            onPress={() => openChat(item.id)}
            onLongPress={() => {
              const session = state?.sessions.find((candidate) => candidate.id === item.id)
              if (session) {
                menu.open(session)
              }
            }}
          />
        )}
        ItemSeparatorComponent={() => <View style={[styles.separator, { backgroundColor: colors.border }]} />}
        ListFooterComponent={
          state && !looking ? (
            <View style={styles.footer}>
              {older > 0 ? (
                <TextButton
                  label={t('chats.older', 'Show older chats ({{count}})', { count: older })}
                  onPress={() => hostState(host.connection).showOlder()}
                />
              ) : null}
              <TextButton
                label={t('chats.archived', 'Archived chats')}
                tone="muted"
                onPress={() => router.push({ pathname: '/h/[hostId]/archived', params: { hostId } })}
              />
            </View>
          ) : undefined
        }
        ListEmptyComponent={
          looking ? (
            <ChatSearchResults query={query} api={api} now={now} onOpen={(hit) => openChat(hit.sessionId, hit.archived)} />
          ) : state ? (
            <View style={styles.empty}>
              <AppText tone="muted" style={styles.center}>
                {narrowed ? t('filter.none', 'No chat matches this filter.') : t('chats.empty', 'No chats on this Mac yet.')}
              </AppText>
              <Button icon={SquarePen} label={t('chats.new', 'New chat')} onPress={newChat} />
            </View>
          ) : error ? (
            <View style={styles.empty}>
              <Notice tone="destructive" text={failureText(error, t('chats.failed', 'Couldn’t load the chats on this Mac.'))} />
              <Button variant="secondary" label={t('host.tryAgain', 'Try again')} onPress={() => hostState(host.connection).refresh()} />
            </View>
          ) : connection.status === 'online' || connection.status === 'connecting' ? (
            <ActivityIndicator style={styles.empty} accessibilityLabel={t('chats.loading', 'Loading chats')} />
          ) : undefined
        }
      />
      {menu.element}
      <FilterSheet visible={filtering} view={view} agents={agents} onChange={setView} onClose={() => setFiltering(false)} />
    </Screen>
  )
}

function ChatListRow(props: { chat: ChatRow; onPress: () => void; onLongPress: () => void }) {
  const { colors } = useTheme()
  const { chat } = props
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityHint={t('chats.holdHint', 'Hold for chat actions')}
      accessibilityActions={[{ name: 'longpress', label: t('chats.actions', 'Chat actions') }]}
      onAccessibilityAction={(event) => event.nativeEvent.actionName === 'longpress' && props.onLongPress()}
      onPress={props.onPress}
      onLongPress={props.onLongPress}
      style={({ pressed }) => [styles.row, { backgroundColor: pressed ? colors.selection : 'transparent' }]}
    >
      <View style={styles.text}>
        <View style={styles.titleLine}>
          {chat.incognito ? <HatGlasses size={14} color={colors.mutedForeground} accessibilityLabel={t('chats.incognito', 'Incognito')} /> : null}
          <AppText numberOfLines={1} style={styles.title}>
            {chat.title}
          </AppText>
        </View>
        <AppText variant="caption" tone="muted" numberOfLines={1}>
          {chat.age ? `${chat.agent} · ${chat.age}` : chat.agent}
        </AppText>
      </View>
      <ChatStatusChip status={chat.status} />
    </Pressable>
  )
}

const styles = StyleSheet.create({
  // iOS insets header buttons itself; the web preview does not.
  header: { flexDirection: 'row', gap: space.md, paddingRight: Platform.OS === 'web' ? space.md : 0 },
  list: { paddingBottom: space.xxl * 2 },
  project: { paddingHorizontal: space.lg, paddingTop: space.xl, paddingBottom: space.xs },
  row: { flexDirection: 'row', alignItems: 'center', gap: space.md, paddingHorizontal: space.lg, paddingVertical: space.md },
  text: { flex: 1, gap: 2 },
  titleLine: { flexDirection: 'row', alignItems: 'center', gap: space.xs },
  title: { flexShrink: 1 },
  separator: { height: StyleSheet.hairlineWidth, marginLeft: space.lg },
  footer: { alignItems: 'center', paddingTop: space.xl, gap: space.md },
  empty: { padding: space.xl, gap: space.lg },
  search: { flexDirection: 'row', alignItems: 'center', gap: space.sm, paddingRight: space.lg },
  searchField: { flex: 1 },
  narrowed: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: space.lg },
  center: { textAlign: 'center' }
})
