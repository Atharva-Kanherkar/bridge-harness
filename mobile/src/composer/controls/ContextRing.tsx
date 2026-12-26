// How full the chat's context window is, as the ring beside the model chip.

import { contextRingText, contextTone, type ContextTone } from '@bridge/shared'
import { Pressable, StyleSheet } from 'react-native'
import Svg, { Circle } from 'react-native-svg'
import { AppText } from '../../components/AppText'
import { space, useTheme, type Palette } from '../../theme'

export function toneColor(colors: Palette, tone: ContextTone): string {
  return tone === 'unknown'
    ? colors.mutedForeground
    : tone === 'high'
      ? colors.warning
      : tone === 'critical'
        ? colors.destructive
        : colors.foreground
}

export function ContextGauge(props: { percent: number | null | undefined; size?: number }) {
  const { colors } = useTheme()
  const size = props.size ?? 20
  const r = 8
  const circumference = 2 * Math.PI * r
  const drawn = props.percent == null ? 0 : Math.max(0, Math.min(100, props.percent))
  return (
    <Svg width={size} height={size} viewBox="0 0 20 20" style={styles.gauge}>
      <Circle cx="10" cy="10" r={r} fill="none" strokeWidth={2.25} stroke={colors.border} />
      {props.percent == null ? null : (
        <Circle
          cx="10"
          cy="10"
          r={r}
          fill="none"
          strokeWidth={2.25}
          strokeLinecap="round"
          stroke={toneColor(colors, contextTone(props.percent))}
          strokeDasharray={circumference}
          strokeDashoffset={circumference * (1 - drawn / 100)}
        />
      )}
    </Svg>
  )
}

export function ContextRing(props: { percent: number | null | undefined; model?: string | null; onPress: () => void }) {
  const { colors } = useTheme()
  const words = contextRingText(props.percent, props.model)
  const known = props.percent != null
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={words.label}
      hitSlop={6}
      onPress={props.onPress}
      style={({ pressed }) => [styles.ring, { opacity: pressed ? 0.6 : 1 }]}
    >
      <ContextGauge percent={props.percent} />
      <AppText variant="caption" style={{ color: known ? toneColor(colors, contextTone(props.percent)) : colors.mutedForeground }}>
        {words.text}
      </AppText>
    </Pressable>
  )
}

const styles = StyleSheet.create({
  gauge: { transform: [{ rotate: '-90deg' }] },
  ring: { flexDirection: 'row', alignItems: 'center', gap: space.xs, height: 32, paddingHorizontal: space.xs }
})
