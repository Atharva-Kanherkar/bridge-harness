// "Recalled N memories" at the head of the transcript (the desktop's
// MemoryUsedChip): read from the Mac's audit of what the chat started with,
// absent at zero. On the phone it opens the memories themselves.

import type { MemoryPacketAudit } from '@bridge/shared'
import { useState } from 'react'
import { Pressable, StyleSheet, View } from 'react-native'
import { AppText } from '../components/AppText'
import { Sheet } from '../composer/controls/Sheet'
import { t } from '../i18n'
import { radius, space, useTheme } from '../theme'

export function memoryChipLabel(count: number): string {
  return count === 1 ? t('memory.recalledOne', 'Recalled 1 memory') : t('memory.recalled', 'Recalled {{count}} memories', { count })
}

export function MemoryChip(props: { audit: MemoryPacketAudit | null | undefined }) {
  const { colors } = useTheme()
  const [open, setOpen] = useState(false)
  const selected = props.audit?.selected ?? []
  if (selected.length === 0) {
    return null
  }
  const label = memoryChipLabel(selected.length)
  return (
    <View style={styles.row}>
      <View style={[styles.rule, { backgroundColor: colors.border }]} />
      <Pressable accessibilityRole="button" accessibilityLabel={label} onPress={() => setOpen(true)} hitSlop={8}>
        <AppText variant="caption" tone="muted">
          {label}
        </AppText>
      </Pressable>
      <View style={[styles.rule, { backgroundColor: colors.border }]} />
      {open ? (
        <Sheet title={t('memory.used', 'Memory used in this chat')} visible onClose={() => setOpen(false)}>
          <AppText variant="caption" tone="muted">
            {t('memory.usedHint', 'Bridge gave the agent these memories when the chat started. Manage them in Memory on your Mac.')}
          </AppText>
          <View style={[styles.list, { borderColor: colors.border, backgroundColor: colors.card }]}>
            {selected.map((item, index) => (
              <View key={item.recordId} style={[styles.item, index > 0 ? { borderTopWidth: StyleSheet.hairlineWidth, borderColor: colors.border } : null]}>
                <AppText>{item.body}</AppText>
                {item.reason ? (
                  <AppText variant="caption" tone="muted">
                    {item.reason}
                  </AppText>
                ) : null}
              </View>
            ))}
          </View>
        </Sheet>
      ) : null}
    </View>
  )
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center', gap: space.md, paddingVertical: space.sm },
  rule: { flex: 1, height: StyleSheet.hairlineWidth },
  list: { borderWidth: StyleSheet.hairlineWidth, borderRadius: radius.lg, overflow: 'hidden' },
  item: { padding: space.md, gap: space.xs }
})
