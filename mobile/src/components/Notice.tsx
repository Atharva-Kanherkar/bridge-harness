import { StyleSheet, View } from 'react-native'
import { radius, space, useTheme } from '../theme'
import { AppText } from './AppText'
import type { Tone } from './status'

/** An inline message: an error to act on, or a note. */
export function Notice(props: { text: string; tone?: Tone }) {
  const { colors } = useTheme()
  const tone = props.tone ?? 'muted'
  const accent =
    tone === 'destructive' ? colors.destructive : tone === 'warning' ? colors.warning : tone === 'success' ? colors.success : colors.border
  return (
    <View
      accessibilityRole={tone === 'destructive' ? 'alert' : 'text'}
      style={[styles.notice, { backgroundColor: colors.muted, borderColor: accent }]}
    >
      <AppText variant="caption" tone={tone === 'muted' ? 'default' : tone}>
        {props.text}
      </AppText>
    </View>
  )
}

const styles = StyleSheet.create({
  notice: { borderRadius: radius.md, borderLeftWidth: 3, paddingHorizontal: space.md, paddingVertical: space.md }
})
