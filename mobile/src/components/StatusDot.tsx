import { View } from 'react-native'
import { useTheme } from '../theme'
import type { Tone } from './status'

export function StatusDot(props: { tone: Tone }) {
  const { colors } = useTheme()
  const color =
    props.tone === 'success'
      ? colors.success
      : props.tone === 'warning'
        ? colors.warning
        : props.tone === 'destructive'
          ? colors.destructive
          : colors.mutedForeground
  return <View accessibilityElementsHidden style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: color }} />
}
