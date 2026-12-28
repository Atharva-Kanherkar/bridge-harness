// The transcript, oldest first, held at its newest row while the person is
// there. Not an inverted list: iOS 26 draws its scroll edge effect and the
// header's insets on the flipped side, which blurred the whole transcript.

import type { DeliveryNote, Rendered } from '@bridge/shared'
import { ArrowDown } from 'lucide-react-native'
import { useMemo, useRef, useState } from 'react'
import {
  ActivityIndicator,
  FlatList,
  Platform,
  Pressable,
  StyleSheet,
  View,
  type NativeScrollEvent,
  type NativeSyntheticEvent
} from 'react-native'
import { AppText } from '../../components/AppText'
import { TextButton } from '../../components/TextButton'
import { t } from '../../i18n'
import { space, useTheme } from '../../theme'
import type { FeedSnapshot, SentMessage } from '../session-feed'
import { RowActionsContext, SentRow, TranscriptRow, type RowActions } from './Rows'

type Line = { key: string; row: Rendered } | { key: string; sent: SentMessage }

/** This close to the newest row still counts as being there. */
const AT_END_PX = 80
/** How long a scroll of the list's own keeps reporting. */
const OWN_SCROLL_MS = 400
/** This far from it, offer the way back. */
const AWAY_PX = 400
/** This close to the oldest row held, read the page before it. */
const EARLIER_PX = 600
/** iOS keeps the rows on screen still when earlier ones are put above them. */
const ANCHOR = { minIndexForVisible: 0 }

export function Transcript(props: {
  chat: FeedSnapshot
  /** The agent is at work, or is about to be. */
  working: boolean
  turnActive: boolean
  /** Captions for messages sent mid-turn, by item key. */
  delivery?: ReadonlyMap<string, DeliveryNote>
  onEarlier: () => void
  onTakeBack: (message: SentMessage) => void
  /** What rows can do: reply to a message, stop a command. */
  actions?: RowActions
}) {
  const { colors } = useTheme()
  const { chat } = props
  const listRef = useRef<FlatList<Line>>(null)
  // Only the person's scrolling moves this; the list's own scrolls do not.
  const atEnd = useRef(true)
  const scrolledAt = useRef(0)
  const held = useRef({ first: '', height: 0, offset: 0, viewport: 0 })
  const [away, setAway] = useState(false)
  const lines = useMemo(
    (): Line[] => [
      ...chat.rows.map((row) => ({ key: row.key, row })),
      ...chat.sent.filter((sent) => sent.status !== 'failed').map((sent) => ({ key: sent.id, sent }))
    ],
    [chat.rows, chat.sent]
  )
  const extra = useMemo(() => ({ turnActive: props.turnActive, delivery: props.delivery }), [props.turnActive, props.delivery])
  // The first window draws whole, so the list opens at its end, not on a guess.
  const [firstWindow] = useState(() => Math.max(12, lines.length))
  const { earlier } = chat

  const earlierIfNear = (offset: number): void => {
    if (offset < EARLIER_PX && earlier.available && !earlier.loading && !earlier.failed) {
      props.onEarlier()
    }
  }
  // From the measured sizes: the list's own scrollToEnd can trail a growing row.
  const toEnd = (animated = false): void => {
    const { height, viewport } = held.current
    scrolledAt.current = Date.now()
    listRef.current?.scrollToOffset({ offset: Math.max(0, height - viewport), animated })
  }

  const onScroll = (event: NativeSyntheticEvent<NativeScrollEvent>): void => {
    const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent
    const fromEnd = contentSize.height - contentOffset.y - layoutMeasurement.height
    held.current.offset = contentOffset.y
    // A scroll just after one of ours is ours (an animated one reports for a while).
    if (Date.now() - scrolledAt.current > OWN_SCROLL_MS) {
      atEnd.current = fromEnd < AT_END_PX
    }
    setAway(fromEnd > AWAY_PX)
    earlierIfNear(contentOffset.y)
  }

  const onContentSizeChange = (_width: number, height: number): void => {
    const before = held.current
    const first = lines[0]?.key ?? ''
    held.current = { ...before, first, height }
    if (atEnd.current) {
      toEnd()
    } else if (Platform.OS === 'web' && before.first && first !== before.first && height > before.height) {
      // The web list has no anchor: keep the same rows in view by hand.
      scrolledAt.current = Date.now()
      listRef.current?.scrollToOffset({ offset: before.offset + height - before.height, animated: false })
    }
    // Too short to scroll, so no scroll will ask for the page before.
    if (before.viewport > 0 && height - before.viewport < EARLIER_PX) {
      earlierIfNear(0)
    }
  }

  return (
    <RowActionsContext.Provider value={props.actions ?? NO_ACTIONS}>
      <View style={styles.fill}>
        <FlatList
          ref={listRef}
          data={lines}
          keyExtractor={(line) => line.key}
          extraData={extra}
          renderItem={({ item }) => (
            <View style={styles.row}>
              {'row' in item ? (
                <TranscriptRow
                  row={item.row}
                  turnActive={props.turnActive}
                  delivery={item.row.kind === 'item' ? props.delivery?.get(item.row.item.key) : undefined}
                />
              ) : (
                <SentRow message={item.sent} onTakeBack={() => props.onTakeBack(item.sent)} />
              )}
            </View>
          )}
          initialNumToRender={firstWindow}
          windowSize={11}
          maintainVisibleContentPosition={ANCHOR}
          contentInsetAdjustmentBehavior="never"
          keyboardDismissMode="interactive"
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={styles.content}
          scrollEventThrottle={100}
          onScroll={onScroll}
          onContentSizeChange={onContentSizeChange}
          // The keyboard or the answer panel took room: stay at the end.
          onLayout={(event) => {
            held.current.viewport = event.nativeEvent.layout.height
            if (atEnd.current) {
              toEnd()
            }
          }}
          ListHeaderComponent={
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
          ListFooterComponent={
            props.working ? (
              <View style={styles.status} accessibilityLiveRegion="polite">
                <ActivityIndicator size="small" color={colors.mutedForeground} />
                <AppText variant="caption" tone="muted">
                  {t('chat.working', 'Working')}
                </AppText>
              </View>
            ) : chat.stopped ? (
              <View style={styles.status}>
                <AppText variant="caption" tone="muted">
                  {t('chat.stopped', 'Stopped')}
                </AppText>
              </View>
            ) : undefined
          }
        />
        {away ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t('chat.toNewest', 'Go to the newest message')}
            onPress={() => {
              atEnd.current = true
              setAway(false)
              toEnd(true)
            }}
            style={[styles.down, { backgroundColor: colors.card, borderColor: colors.border }]}
          >
            <ArrowDown size={18} color={colors.foreground} />
          </Pressable>
        ) : null}
      </View>
    </RowActionsContext.Provider>
  )
}

const NO_ACTIONS: RowActions = {}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  content: { paddingHorizontal: space.lg, paddingVertical: space.md },
  row: { paddingVertical: space.sm },
  status: { flexDirection: 'row', alignItems: 'center', gap: space.sm, paddingVertical: space.sm },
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
