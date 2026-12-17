// The transcript as a list anchored to its newest row. Inverted, so opening
// a long chat draws only what is on screen, and new text grows upward from
// the bottom without a scroll.

import type { Rendered } from '@bridge/shared'
import { ArrowDown } from 'lucide-react-native'
import { useMemo, useRef, useState } from 'react'
import { ActivityIndicator, FlatList, Pressable, StyleSheet, View } from 'react-native'
import { AppText } from '../../components/AppText'
import { TextButton } from '../../components/TextButton'
import { t } from '../../i18n'
import { space, useTheme } from '../../theme'
import type { FeedSnapshot, SentMessage } from '../session-feed'
import { SentRow, TranscriptRow } from './Rows'

type Line = { key: string; row: Rendered } | { key: string; sent: SentMessage }

/** This far from the newest row, offer the way back. */
const AWAY_PX = 400
const ANCHOR = { minIndexForVisible: 1, autoscrollToTopThreshold: 80 }

export function Transcript(props: {
  chat: FeedSnapshot
  /** The agent is at work, or is about to be. */
  working: boolean
  turnActive: boolean
  onEarlier: () => void
  onTakeBack: (message: SentMessage) => void
}) {
  const { colors } = useTheme()
  const { chat } = props
  const listRef = useRef<FlatList<Line>>(null)
  const [away, setAway] = useState(false)
  const lines = useMemo(
    (): Line[] =>
      [
        ...chat.rows.map((row) => ({ key: row.key, row })),
        ...chat.sent.filter((sent) => sent.status !== 'failed').map((sent) => ({ key: sent.id, sent }))
      ].toReversed(),
    [chat.rows, chat.sent]
  )
  const { earlier } = chat
  return (
    <View style={styles.fill}>
      <FlatList
        ref={listRef}
        inverted
        data={lines}
        keyExtractor={(line) => line.key}
        renderItem={({ item }) => (
          <View style={styles.row}>
            {'row' in item ? (
              <TranscriptRow row={item.row} turnActive={props.turnActive} />
            ) : (
              <SentRow message={item.sent} onTakeBack={() => props.onTakeBack(item.sent)} />
            )}
          </View>
        )}
        initialNumToRender={12}
        windowSize={9}
        maintainVisibleContentPosition={ANCHOR}
        keyboardDismissMode="interactive"
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={styles.content}
        onEndReachedThreshold={1}
        onEndReached={() => {
          if (earlier.available && !earlier.failed) {
            props.onEarlier()
          }
        }}
        scrollEventThrottle={100}
        onScroll={(event) => setAway(event.nativeEvent.contentOffset.y > AWAY_PX)}
        ListHeaderComponent={
          props.working ? (
            <View style={styles.working} accessibilityLiveRegion="polite">
              <ActivityIndicator size="small" color={colors.mutedForeground} />
              <AppText variant="caption" tone="muted">
                {t('chat.working', 'Working')}
              </AppText>
            </View>
          ) : undefined
        }
        ListFooterComponent={
          earlier.loading ? (
            <ActivityIndicator style={styles.earlier} accessibilityLabel={t('chat.loadingEarlier', 'Loading earlier messages')} />
          ) : earlier.failed ? (
            <View style={styles.earlier}>
              <AppText variant="caption" tone="muted">
                {t('chat.earlierFailed', 'Couldn’t load earlier messages.')}
              </AppText>
              <TextButton label={t('host.tryAgain', 'Try again')} onPress={props.onEarlier} />
            </View>
          ) : undefined
        }
      />
      {away ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t('chat.toNewest', 'Go to the newest message')}
          onPress={() => listRef.current?.scrollToOffset({ offset: 0, animated: true })}
          style={[styles.down, { backgroundColor: colors.card, borderColor: colors.border }]}
        >
          <ArrowDown size={18} color={colors.foreground} />
        </Pressable>
      ) : null}
    </View>
  )
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  content: { paddingHorizontal: space.lg, paddingVertical: space.md },
  row: { paddingVertical: space.sm },
  working: { flexDirection: 'row', alignItems: 'center', gap: space.sm, paddingVertical: space.sm },
  earlier: { alignItems: 'center', gap: space.xs, paddingVertical: space.lg },
  down: {
    position: 'absolute',
    right: space.lg,
    bottom: space.md,
    width: 40,
    height: 40,
    borderRadius: 20,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center'
  }
})
