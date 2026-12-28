import { StyleSheet, View } from 'react-native'
import { AppText } from '../components/AppText'
import { t } from '../i18n'
import { space, useTheme } from '../theme'
import type { ChatStatus } from './chat-list'

/** A chat's state in a word, with its colour. Idle says nothing. */
export function ChatStatusChip(props: { status: ChatStatus }) {
  const { colors } = useTheme()
  if (props.status === 'idle') {
    return null
  }
  const [text, color] =
    props.status === 'working'
      ? [t('chat.working', 'Working'), colors.success]
      : props.status === 'waiting'
        ? [t('chat.waiting', 'Waiting on you'), colors.info]
        : [t('chat.failed', 'Failed'), colors.destructive]
  return (
    <View style={[styles.chip, { borderColor: colors.border, backgroundColor: colors.muted }]}>
      <View style={[styles.dot, { backgroundColor: color }]} />
      <AppText variant="caption">{text}</AppText>
    </View>
  )
}

const styles = StyleSheet.create({
  chip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.xs + 2,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: space.sm,
    paddingVertical: 2
  },
  dot: { width: 6, height: 6, borderRadius: 3 }
})
