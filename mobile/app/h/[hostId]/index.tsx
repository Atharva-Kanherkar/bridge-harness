// One Mac: its chats by project, live.

import { Stack, useLocalSearchParams, useRouter } from 'expo-router'
import { Laptop, SquarePen } from 'lucide-react-native'
import { useMemo } from 'react'
import { ActivityIndicator, Platform, Pressable, SectionList, StyleSheet, View } from 'react-native'
import { AppText } from '../../../src/components/AppText'
import { Button } from '../../../src/components/Button'
import { failureText } from '../../../src/components/failure'
import { HeaderButton } from '../../../src/components/HeaderButton'
import { Notice } from '../../../src/components/Notice'
import { Screen } from '../../../src/components/Screen'
import { t } from '../../../src/i18n'
import { useConnectionState, useHost, useHostState, useNow } from '../../../src/services/hooks'
import { chatSections, type ChatRow } from '../../../src/session/chat-list'
import { ChatStatusChip } from '../../../src/session/ChatStatusChip'
import { ConnectionBar } from '../../../src/session/ConnectionBar'
import { hostState } from '../../../src/session/host-state'
import { space, useTheme } from '../../../src/theme'

export default function HostScreen() {
  const router = useRouter()
  const { colors } = useTheme()
  const { hostId } = useLocalSearchParams<{ hostId: string }>()
  const host = useHost(hostId)
  const connection = useConnectionState(host?.connection)
  const { state, error } = useHostState(host?.connection)
  const now = useNow(true, 60_000)
  const sections = useMemo(
    () => (state ? chatSections(state, now).map((section) => ({ ...section, data: section.chats })) : []),
    [state, now]
  )

  if (!host) {
    return (
      <Screen>
        <Notice text={t('host.missing', 'This Mac is not paired with this iPhone.')} />
        <Button label={t('host.home', 'Back to Macs')} onPress={() => router.dismissTo('/')} />
      </Screen>
    )
  }

  const openConnection = (): void => router.push({ pathname: '/h/[hostId]/connection', params: { hostId } })
  const newChat = (): void => router.push({ pathname: '/h/[hostId]/new-chat', params: { hostId } })

  return (
    <Screen scroll={false}>
      <Stack.Screen
        options={{
          title: host.macName,
          headerRight: () => (
            <View style={styles.header}>
              <HeaderButton icon={Laptop} label={t('host.connection', 'Connection')} onPress={openConnection} />
              <HeaderButton icon={SquarePen} label={t('chats.new', 'New chat')} onPress={newChat} />
            </View>
          )
        }}
      />
      <SectionList
        sections={sections}
        keyExtractor={(chat) => chat.id}
        contentInsetAdjustmentBehavior="automatic"
        // In the list, so it sits below the header wherever iOS puts the list.
        ListHeaderComponent={<ConnectionBar state={connection} onPress={openConnection} />}
        contentContainerStyle={styles.list}
        stickySectionHeadersEnabled={false}
        renderSectionHeader={({ section }) => (
          <AppText variant="section" tone="muted" style={styles.project} numberOfLines={1}>
            {section.project ?? t('chats.noProject', 'No project')}
          </AppText>
        )}
        renderItem={({ item }) => (
          <ChatListRow
            chat={item}
            onPress={() => router.push({ pathname: '/h/[hostId]/chat/[sessionId]', params: { hostId, sessionId: item.id } })}
          />
        )}
        ItemSeparatorComponent={() => <View style={[styles.separator, { backgroundColor: colors.border }]} />}
        ListEmptyComponent={
          state ? (
            <View style={styles.empty}>
              <AppText tone="muted" style={styles.center}>
                {t('chats.empty', 'No chats on this Mac yet.')}
              </AppText>
              <Button icon={SquarePen} label={t('chats.new', 'New chat')} onPress={newChat} />
            </View>
          ) : error ? (
            <View style={styles.empty}>
              <Notice tone="destructive" text={failureText(error, t('chats.failed', 'Couldn’t load the chats on this Mac.'))} />
              <Button
                variant="secondary"
                label={t('host.tryAgain', 'Try again')}
                onPress={() => hostState(host.connection).refresh()}
              />
            </View>
          ) : connection.status === 'online' || connection.status === 'connecting' ? (
            <ActivityIndicator style={styles.empty} accessibilityLabel={t('chats.loading', 'Loading chats')} />
          ) : undefined
        }
      />
    </Screen>
  )
}

function ChatListRow(props: { chat: ChatRow; onPress: () => void }) {
  const { colors } = useTheme()
  const { chat } = props
  return (
    <Pressable
      accessibilityRole="button"
      onPress={props.onPress}
      style={({ pressed }) => [styles.row, { backgroundColor: pressed ? colors.selection : 'transparent' }]}
    >
      <View style={styles.text}>
        <AppText numberOfLines={1}>{chat.title}</AppText>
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
  separator: { height: StyleSheet.hairlineWidth, marginLeft: space.lg },
  empty: { padding: space.xl, gap: space.lg },
  center: { textAlign: 'center' }
})
