// Words picked out of one message: cite them in the composer, ask a side chat
// about them, or copy them.
// The phone's text selection has no room for actions of its own, so the
// message opens here, where a selection is something the app can read.

import { citedTarget, quoteSelection, type ReplyTarget } from '@bridge/shared'
import { useState } from 'react'
import { StyleSheet, TextInput, View } from 'react-native'
import { AppText } from '../../components/AppText'
import { Button } from '../../components/Button'
import { Sheet } from '../../composer/controls/Sheet'
import { t } from '../../i18n'
import { radius, space, type, useTheme } from '../../theme'
import { useCopy } from './actions'

export function SelectSheet(props: {
  visible: boolean
  text: string
  entryId: string | undefined
  onCite?: ((target: ReplyTarget) => void) | undefined
  /** Opens a side chat with the words quoted as its first message. */
  onAskAside?: ((quoted: string) => void) | undefined
  onClose: () => void
}) {
  const { colors } = useTheme()
  const [range, setRange] = useState({ start: 0, end: 0 })
  const { copied, copy } = useCopy()
  const picked = props.text.slice(Math.min(range.start, range.end), Math.max(range.start, range.end)).trim()
  const { onCite, onAskAside } = props
  return (
    <Sheet title={t('select.title', 'Select text')} visible={props.visible} onClose={props.onClose}>
      <AppText variant="caption" tone="muted">
        {t('select.hint', 'Hold a word, then drag the handles to pick the words you want.')}
      </AppText>
      <TextInput
        accessibilityLabel={t('select.message', 'Message text')}
        value={props.text}
        // Never changes: a key or a paste puts the same words back.
        onChangeText={() => {}}
        showSoftInputOnFocus={false}
        multiline
        scrollEnabled={false}
        onSelectionChange={(event) => setRange(event.nativeEvent.selection)}
        style={[type.body, styles.text, { color: colors.foreground, backgroundColor: colors.card, borderColor: colors.border }]}
      />
      <View style={styles.actions}>
        {onCite ? (
          <Button
            label={t('select.cite', 'Cite text')}
            disabled={!picked}
            onPress={() => {
              onCite(citedTarget(picked, props.entryId))
              props.onClose()
            }}
          />
        ) : null}
        {onAskAside ? (
          <Button
            variant="secondary"
            label={t('select.aside', 'Ask in side chat')}
            disabled={!picked}
            onPress={() => {
              onAskAside(quoteSelection(picked))
              props.onClose()
            }}
          />
        ) : null}
        <Button
          variant="secondary"
          label={copied ? t('row.copied', 'Copied') : t('select.copy', 'Copy selection')}
          disabled={!picked}
          onPress={() => copy(picked)}
        />
      </View>
    </Sheet>
  )
}

const styles = StyleSheet.create({
  text: { borderWidth: StyleSheet.hairlineWidth, borderRadius: radius.md, padding: space.md, textAlignVertical: 'top' },
  actions: { gap: space.sm }
})
