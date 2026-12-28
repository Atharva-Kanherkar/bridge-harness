import { Pressable, StyleSheet, View } from 'react-native'
import { AppText } from '../components/AppText'
import { radius, space, useTheme } from '../theme'

/** One of a few views of the same thing, like the desktop's segmented control. */
export function Segments<T extends string | number>(props: {
  label: string
  options: readonly { value: T; label: string }[]
  value: T
  onChange: (value: T) => void
}) {
  const { colors } = useTheme()
  return (
    <View accessibilityRole="tablist" accessibilityLabel={props.label} style={[styles.bar, { backgroundColor: colors.muted }]}>
      {props.options.map((option) => {
        const on = option.value === props.value
        return (
          <Pressable
            key={String(option.value)}
            accessibilityRole="tab"
            accessibilityLabel={option.label}
            accessibilityState={{ selected: on }}
            onPress={() => props.onChange(option.value)}
            style={[styles.option, on ? { backgroundColor: colors.background, borderColor: colors.border } : null]}
          >
            <AppText variant="caption" tone={on ? 'default' : 'muted'} numberOfLines={1}>
              {option.label}
            </AppText>
          </Pressable>
        )
      })}
    </View>
  )
}

const styles = StyleSheet.create({
  bar: { flexDirection: 'row', borderRadius: radius.md, padding: 2, gap: 2 },
  option: {
    flex: 1,
    alignItems: 'center',
    paddingVertical: space.xs + 2,
    borderRadius: radius.md - 2,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: 'transparent'
  }
})
