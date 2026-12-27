// Chats put away on this Mac, newest first. Unarchive brings one back to the
// list; it never restores a checkout or starts an agent.

import { chatListTime, harnessLabel, type ArchivedChat } from '@bridge/shared'
import { Stack, useFocusEffect, useLocalSearchParams, useRouter } from 'expo-router'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ActivityIndicator, FlatList, Pressable, StyleSheet, TextInput, View } from 'react-native'
import { AppText } from '../../../src/components/AppText'
import { Button } from '../../../src/components/Button'
import { failureText } from '../../../src/components/failure'
import { Notice } from '../../../src/components/Notice'
import { Screen } from '../../../src/components/Screen'
import { TextButton } from '../../../src/components/TextButton'
import { t } from '../../../src/i18n'
import { useConnectionState, useHost, useNow } from '../../../src/services/hooks'
import { radius, space, type, useTheme } from '../../../src/theme'
import type { HostEntry } from '../../../src/transport/hosts/host-registry'
import { MacApi } from '../../../src/transport/rpc/methods'

const DEBOUNCE_MS = 180

export default function ArchivedScreen() {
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
  return <Archived host={host} />
}

function Archived(props: { host: HostEntry }) {
  const router = useRouter()
  const { colors } = useTheme()
  const { host } = props
  const api = useMemo(() => new MacApi(host.connection), [host.connection])
  const online = useConnectionState(host.connection).status === 'online'
  const now = useNow(true, 60_000)
  const [query, setQuery] = useState('')
  const [chats, setChats] = useState<ArchivedChat[] | null>(null)
  const [hasMore, setHasMore] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const generation = useRef(0)

  const load = useCallback(
    (words: string, offset: number): void => {
      generation.current += offset === 0 ? 1 : 0
      const asked = generation.current
      api.archivedChats(words, offset).then(
        (page) => {
          if (asked === generation.current) {
            setChats((current) => (offset === 0 ? page.chats : [...(current ?? []), ...page.chats]))
            setHasMore(page.hasMore)
            setFailure(null)
          }
        },
        (error: unknown) => {
          if (asked === generation.current) {
            setFailure(failureText(error, t('archived.failed', 'Couldn’t load the archived chats.')))
          }
        }
      )
    },
    [api]
  )

  useEffect(() => {
    if (!online) {
      return
    }
    const timer = setTimeout(() => load(query.trim(), 0), DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [load, query, online])

  // Back from a chat unarchived inside it: the list reads again.
  const seen = useRef(false)
  const words = query.trim()
  useFocusEffect(
    useCallback(() => {
      if (seen.current && online) {
        load(words, 0)
      }
      seen.current = true
    }, [load, words, online])
  )

  const unarchive = (chat: ArchivedChat): void => {
    setBusy(chat.id)
    api.unarchiveChat(chat.id).then(
      () => {
        setChats((current) => current?.filter((one) => one.id !== chat.id) ?? null)
        setBusy(null)
      },
      (error: unknown) => {
        setFailure(failureText(error, t('archived.unarchiveFailed', 'Couldn’t unarchive the chat.')))
        setBusy(null)
      }
    )
  }

  return (
    <Screen scroll={false}>
      <Stack.Screen options={{ title: t('archived.title', 'Archived chats') }} />
      <FlatList
        data={chats ?? []}
        keyExtractor={(chat) => chat.id}
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={styles.list}
        ListHeaderComponent={
          <View style={styles.head}>
            <TextInput
              accessibilityLabel={t('archived.search', 'Search archived chats')}
              placeholder={t('archived.search', 'Search archived chats')}
              placeholderTextColor={colors.mutedForeground}
              value={query}
              onChangeText={setQuery}
              autoCorrect={false}
              style={[type.body, styles.input, { color: colors.foreground, backgroundColor: colors.muted }]}
            />
            {failure ? <Notice tone="destructive" text={failure} /> : null}
          </View>
        }
        renderItem={({ item }) => {
          const age = chatListTime(Date.parse(item.archivedAt), now)
          return (
            <View style={[styles.row, { borderColor: colors.border }]}>
              <Pressable
                accessibilityRole="button"
                onPress={() => router.push({ pathname: '/h/[hostId]/chat/[sessionId]', params: { hostId: host.hostId, sessionId: item.id, archived: '1' } })}
                style={({ pressed }) => [styles.text, { backgroundColor: pressed ? colors.selection : 'transparent' }]}
              >
                <AppText numberOfLines={1}>{item.title}</AppText>
                <AppText variant="caption" tone="muted" numberOfLines={1}>
                  {[item.workspaceTitle ?? t('chats.noProject', 'No project'), harnessLabel(item.harness), age].filter(Boolean).join(' · ')}
                </AppText>
              </Pressable>
              <TextButton
                label={t('archived.unarchive', 'Unarchive')}
                accessibilityLabel={t('archived.unarchiveChat', 'Unarchive {{title}}', { title: item.title })}
                disabled={!online || busy !== null}
                onPress={() => unarchive(item)}
              />
            </View>
          )
        }}
        ListEmptyComponent={
          chats === null ? (
            online ? (
              <ActivityIndicator style={styles.empty} accessibilityLabel={t('archived.loading', 'Loading archived chats')} />
            ) : undefined
          ) : (
            <AppText tone="muted" style={styles.empty}>
              {query.trim() ? t('archived.noMatch', 'No archived chat matches that.') : t('archived.none', 'No archived chats.')}
            </AppText>
          )
        }
        ListFooterComponent={
          hasMore ? (
            <View style={styles.more}>
              <Button variant="secondary" label={t('archived.more', 'Show more')} onPress={() => load(query.trim(), chats?.length ?? 0)} />
            </View>
          ) : undefined
        }
      />
    </Screen>
  )
}

const styles = StyleSheet.create({
  list: { paddingBottom: space.xxl * 2 },
  head: { padding: space.lg, gap: space.md },
  input: { borderRadius: radius.md, paddingHorizontal: space.md, paddingVertical: space.sm + 1 },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.md,
    paddingHorizontal: space.lg,
    paddingVertical: space.md,
    borderBottomWidth: StyleSheet.hairlineWidth
  },
  text: { flex: 1, gap: 2 },
  empty: { padding: space.xl, textAlign: 'center' },
  more: { padding: space.lg }
})
