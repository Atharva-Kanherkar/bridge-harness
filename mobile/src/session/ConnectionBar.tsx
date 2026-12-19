import { ChevronRight } from 'lucide-react-native'
import { Pressable, StyleSheet } from 'react-native'
import { AppText } from '../components/AppText'
import { describeConnection } from '../components/status'
import { StatusDot } from '../components/StatusDot'
import { useNow } from '../services/hooks'
import { space, useTheme } from '../theme'
import type { ConnectionState } from '../transport/connection/host-connection'

/** Says the Mac is out of reach, over what was last read from it. Nothing while connected. */
export function ConnectionBar(props: { state: ConnectionState; onPress: () => void }) {
  const { colors } = useTheme()
  const now = useNow(props.state.status === 'waiting')
  if (props.state.status === 'online') {
    return null
  }
  const status = describeConnection(props.state, now)
  return (
    <Pressable
      accessibilityRole="button"
      onPress={props.onPress}
      style={[styles.bar, { backgroundColor: colors.muted, borderBottomColor: colors.border }]}
    >
      <StatusDot tone={status.tone} />
      <AppText variant="caption" style={styles.text} numberOfLines={2}>
        {status.text}
      </AppText>
      <ChevronRight size={16} color={colors.mutedForeground} />
    </Pressable>
  )
}

const styles = StyleSheet.create({
  bar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.sm,
    minHeight: 40,
    paddingHorizontal: space.lg,
    paddingVertical: space.sm,
    borderBottomWidth: StyleSheet.hairlineWidth
  },
  text: { flex: 1 }
})
