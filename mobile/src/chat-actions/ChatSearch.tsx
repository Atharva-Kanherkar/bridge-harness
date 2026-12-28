// Search across all chats from the chat list (the desktop's ChatSearchResults):
// the Mac's index answers as the person types; when it is unsure, Search
// deeper may run a model. An answer for older words never replaces a newer one.

import {
  CHAT_SEARCH_DEBOUNCE_MS,
  CHAT_SEARCH_MIN_CHARS,
  canSearchDeeper,
  chatListTime,
  harnessLabel,
  queryTerms,
  type ChatSearchHit,
  type SearchChatsResult
} from '@bridge/shared'
import { Archive, Search, X } from 'lucide-react-native'
import { useEffect, useRef, useState } from 'react'
import { ActivityIndicator, Pressable, StyleSheet, TextInput, View } from 'react-native'
import { AppText } from '../components/AppText'
import { Button } from '../components/Button'
import { failureText } from '../components/failure'
import { t } from '../i18n'
import { radius, space, type, useTheme } from '../theme'
import type { MacApi } from '../transport/rpc/methods'
import { Marked } from './Marked'

export function ChatSearchField(props: { query: string; onQuery: (query: string) => void }) {
  const { colors } = useTheme()
  return (
    <View style={[styles.field, { backgroundColor: colors.muted }]}>
      <Search size={16} color={colors.mutedForeground} />
      <TextInput
        accessibilityLabel={t('search.all', 'Search chats')}
        placeholder={t('search.allPlaceholder', 'Search chats')}
        placeholderTextColor={colors.mutedForeground}
        value={props.query}
        onChangeText={props.onQuery}
        autoCorrect={false}
        returnKeyType="search"
        style={[type.body, styles.input, { color: colors.foreground }]}
      />
      {props.query ? (
        <Pressable accessibilityRole="button" accessibilityLabel={t('search.clear', 'Clear search')} hitSlop={8} onPress={() => props.onQuery('')}>
          <X size={16} color={colors.mutedForeground} />
        </Pressable>
      ) : null}
    </View>
  )
}

/** Whether the words are long enough to ask the Mac. */
export function searching(query: string): boolean {
  return query.trim().length >= CHAT_SEARCH_MIN_CHARS
}

type ResultsProps = { query: string; api: Pick<MacApi, 'searchChats'>; now: number; onOpen: (hit: ChatSearchHit) => void }

/** Each set of words gets results of its own: nothing found for older words stays on screen. */
export function ChatSearchResults(props: ResultsProps) {
  return <Results key={props.query.trim()} {...props} />
}

function Results(props: ResultsProps) {
  const { colors } = useTheme()
  const { api } = props
  const words = props.query.trim()
  const [result, setResult] = useState<SearchChatsResult>()
  const [loading, setLoading] = useState(true)
  const [deep, setDeep] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  // Search deeper bumps it, so the typed answer arriving late cannot replace the deep one.
  const generation = useRef(0)

  useEffect(() => {
    const asked = generation.current
    const timer = setTimeout(() => {
      api.searchChats(words).then(
        (answer) => {
          if (asked === generation.current) {
            setResult(answer)
            setLoading(false)
          }
        },
        (error: unknown) => {
          if (asked === generation.current) {
            setFailure(failureText(error, t('search.allFailed', 'Couldn’t search your chats.')))
            setLoading(false)
          }
        }
      )
    }, CHAT_SEARCH_DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [api, words])

  const searchDeeper = (): void => {
    generation.current += 1
    const asked = generation.current
    setDeep(true)
    api.searchChats(words, true).then(
      (answer) => {
        if (asked === generation.current) {
          setResult(answer)
          setDeep(false)
        }
      },
      (error: unknown) => {
        if (asked === generation.current) {
          setFailure(failureText(error, t('search.deepFailed', 'Couldn’t search deeper.')))
          setDeep(false)
        }
      }
    )
  }

  const hits = result?.hits ?? []
  const terms = result?.terms.length ? result.terms : queryTerms(words)
  return (
    <View style={styles.results} accessibilityState={{ busy: loading || deep }}>
      <AppText variant="section" tone="muted">
        {t('search.inConversations', 'In conversations')}
      </AppText>
      {loading ? (
        <View style={styles.wait}>
          <ActivityIndicator size="small" color={colors.mutedForeground} />
          <AppText tone="muted">{t('search.searchingFor', 'Searching for “{{query}}”…', { query: words })}</AppText>
        </View>
      ) : null}
      {hits.map((hit) => {
        const age = chatListTime(Date.parse(hit.lastActiveAt), props.now)
        const meta = [hit.workspaceTitle, harnessLabel(hit.harness), hit.why, hit.ended && !hit.archived ? t('search.ended', 'Ended') : null]
          .filter(Boolean)
          .join(' · ')
        return (
          <Pressable
            key={hit.sessionId}
            accessibilityRole="button"
            accessibilityLabel={hit.archived ? t('search.archivedHit', '{{title}}, archived', { title: hit.title }) : hit.title}
            onPress={() => props.onOpen(hit)}
            style={({ pressed }) => [styles.hit, { backgroundColor: pressed ? colors.selection : 'transparent', opacity: deep ? 0.6 : 1 }]}
          >
            <View style={styles.head}>
              <AppText numberOfLines={1} style={styles.title}>
                {hit.title}
              </AppText>
              {hit.archived ? <Archive size={14} color={colors.mutedForeground} /> : null}
              {age ? (
                <AppText variant="caption" tone="muted">
                  {age}
                </AppText>
              ) : null}
            </View>
            <AppText variant="caption" tone="muted" numberOfLines={1}>
              {meta}
            </AppText>
            {hit.snippet ? <Marked text={hit.snippet} terms={terms} /> : null}
          </Pressable>
        )
      })}
      {result && !loading && !deep && hits.length === 0 ? (
        <View style={styles.empty}>
          <AppText>{t('search.noMatches', 'No matches for “{{query}}”.', { query: words })}</AppText>
          <AppText variant="caption" tone="muted">
            {t('search.tryShorter', 'Try a shorter phrase or check the spelling.')}
          </AppText>
        </View>
      ) : null}
      {result?.detail && !loading && !deep ? (
        <AppText variant="caption" tone="muted">
          {result.detail}
        </AppText>
      ) : null}
      {failure ? (
        <AppText variant="caption" tone="destructive">
          {failure}
        </AppText>
      ) : null}
      {!loading && canSearchDeeper(result) ? (
        <View style={styles.deeper}>
          <Button variant="secondary" label={t('search.deeper', 'Search deeper')} busy={deep} onPress={searchDeeper} />
          <AppText variant="caption" tone="muted">
            {t('search.deeperHint', 'May use a model to find related chats.')}
          </AppText>
        </View>
      ) : null}
    </View>
  )
}

const styles = StyleSheet.create({
  field: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.sm,
    marginHorizontal: space.lg,
    marginTop: space.sm,
    paddingHorizontal: space.md,
    borderRadius: radius.md
  },
  input: { flex: 1, paddingVertical: space.sm + 1 },
  results: { paddingHorizontal: space.lg, paddingTop: space.lg, gap: space.xs },
  wait: { flexDirection: 'row', alignItems: 'center', gap: space.sm, paddingVertical: space.sm },
  hit: { paddingVertical: space.sm, paddingHorizontal: space.sm, marginHorizontal: -space.sm, borderRadius: radius.md, gap: 2 },
  head: { flexDirection: 'row', alignItems: 'center', gap: space.sm },
  title: { flex: 1 },
  empty: { gap: space.xs, paddingVertical: space.sm },
  deeper: { gap: space.xs, paddingTop: space.md }
})
