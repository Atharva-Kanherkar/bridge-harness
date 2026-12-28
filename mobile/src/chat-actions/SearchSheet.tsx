// Search this chat (the desktop's SessionRecallSearch): its stored history,
// paged, and a tap that shows the match in the chat. A match the chat has not
// loaded is said so; the chat never switches branch to reach it.

import {
  RECALL_PAGE_SIZE,
  RECALL_UNAVAILABLE,
  chatListTime,
  queryTerms,
  recallPosition,
  recallRole,
  type SessionRecallHit
} from '@bridge/shared'
import { useEffect, useRef, useState } from 'react'
import { ActivityIndicator, Pressable, StyleSheet, TextInput, View } from 'react-native'
import { AppText } from '../components/AppText'
import { Button } from '../components/Button'
import { failureText } from '../components/failure'
import { Notice } from '../components/Notice'
import { Sheet } from '../composer/controls/Sheet'
import { t } from '../i18n'
import { radius, space, type, useTheme } from '../theme'
import type { MacApi } from '../transport/rpc/methods'
import { Marked } from './Marked'

const DEBOUNCE_MS = 180

export function SearchSheet(props: {
  sessionId: string
  api: Pick<MacApi, 'searchEntries'>
  now: number
  /** Resolves false when the chat cannot show that entry. */
  onJump: (entryId: string) => boolean
  onClose: () => void
}) {
  const { colors } = useTheme()
  const { api, sessionId } = props
  const [query, setQuery] = useState('')
  const [hits, setHits] = useState<SessionRecallHit[]>([])
  const [hasMore, setHasMore] = useState(false)
  const [status, setStatus] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle')
  const [failure, setFailure] = useState<string | null>(null)
  const [unavailable, setUnavailable] = useState(false)
  const [more, setMore] = useState(false)
  // A page asked for under older words lands nowhere.
  const generation = useRef(0)

  // New words retire the old matches at once; the search itself waits a beat.
  const change = (next: string): void => {
    generation.current += 1
    setQuery(next)
    setHits([])
    setHasMore(false)
    setFailure(null)
    setUnavailable(false)
    setStatus(next.trim() ? 'loading' : 'idle')
  }

  useEffect(() => {
    const asked = generation.current
    const words = query.trim()
    if (!words) {
      return
    }
    const timer = setTimeout(() => {
      api.searchEntries(sessionId, words, RECALL_PAGE_SIZE, 0).then(
        (result) => {
          if (asked === generation.current) {
            setHits(result.hits)
            setHasMore(result.hasMore ?? false)
            setStatus('ready')
          }
        },
        (error: unknown) => {
          if (asked === generation.current) {
            setStatus('error')
            setFailure(failureText(error, t('search.chatFailed', 'Couldn’t search this chat.')))
          }
        }
      )
    }, DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [api, sessionId, query])

  const loadMore = (): void => {
    const asked = generation.current
    setMore(true)
    api.searchEntries(sessionId, query.trim(), RECALL_PAGE_SIZE, hits.length).then(
      (result) => {
        if (asked === generation.current) {
          setHits((current) => [...current, ...result.hits])
          setHasMore(result.hasMore ?? false)
        }
        setMore(false)
      },
      (error: unknown) => {
        if (asked === generation.current) {
          setFailure(failureText(error, t('search.moreFailed', 'Couldn’t load more results.')))
        }
        setMore(false)
      }
    )
  }

  const terms = queryTerms(query)
  return (
    <Sheet title={t('search.chat', 'Search this chat')} visible onClose={props.onClose}>
      <View style={styles.head}>
        <TextInput
          accessibilityLabel={t('search.chat', 'Search this chat')}
          placeholder={t('search.chatPlaceholder', 'Search this chat…')}
          placeholderTextColor={colors.mutedForeground}
          value={query}
          onChangeText={change}
          autoFocus
          autoCorrect={false}
          returnKeyType="search"
          style={[type.body, styles.input, { color: colors.foreground, backgroundColor: colors.card, borderColor: colors.border }]}
        />
        <AppText variant="caption" tone="muted">
          {hits.length
            ? `${t('search.chatOnly', 'This chat only')} · ${recallPosition(-1, hits.length, hasMore)}`
            : t('search.chatOnly', 'This chat only')}
        </AppText>
      </View>
      {failure ? <Notice tone="destructive" text={failure} /> : null}
      {unavailable ? <Notice text={t('search.unavailable', RECALL_UNAVAILABLE)} /> : null}
      {status === 'loading' ? <ActivityIndicator accessibilityLabel={t('search.searchingChat', 'Searching this chat')} /> : null}
      {status === 'ready' && hits.length === 0 ? (
        <AppText tone="muted">{t('search.noChatMatches', 'No matches in this chat.')}</AppText>
      ) : null}
      {hits.length > 0 ? (
        <View style={[styles.list, { borderColor: colors.border, backgroundColor: colors.card }]}>
          {hits.map((hit, index) => (
            <Pressable
              key={hit.entryId}
              accessibilityRole="button"
              accessibilityLabel={`${recallRole(hit.kind)}: ${hit.snippet}`}
              onPress={() => {
                if (props.onJump(hit.entryId)) {
                  props.onClose()
                } else {
                  setUnavailable(true)
                }
              }}
              style={({ pressed }) => [
                styles.hit,
                index > 0 ? { borderTopWidth: StyleSheet.hairlineWidth, borderColor: colors.border } : null,
                { backgroundColor: pressed ? colors.selection : 'transparent' }
              ]}
            >
              <AppText variant="caption" tone="muted">
                {[recallRole(hit.kind), chatListTime(Date.parse(hit.createdAt), props.now)].filter(Boolean).join(' · ')}
              </AppText>
              <Marked text={hit.snippet} terms={terms} tone="default" />
            </Pressable>
          ))}
        </View>
      ) : null}
      {hasMore ? <Button variant="secondary" label={t('search.more', 'Show more')} busy={more} onPress={loadMore} /> : null}
    </Sheet>
  )
}

const styles = StyleSheet.create({
  head: { gap: space.sm },
  input: { borderWidth: StyleSheet.hairlineWidth, borderRadius: radius.md, paddingHorizontal: space.md, paddingVertical: space.sm + 2 },
  list: { borderWidth: StyleSheet.hairlineWidth, borderRadius: radius.lg, overflow: 'hidden' },
  hit: { paddingHorizontal: space.md, paddingVertical: space.sm + 2, gap: 2 }
})
