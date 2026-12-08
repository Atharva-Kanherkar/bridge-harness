import type { LucideIcon } from 'lucide-react-native'
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native'
import { radius, space, type, useTheme } from '../theme'

export function Button(props: {
  label: string
  onPress: () => void
  variant?: 'primary' | 'secondary' | 'destructive'
  icon?: LucideIcon
  busy?: boolean
  disabled?: boolean
}) {
  const { colors } = useTheme()
  const variant = props.variant ?? 'primary'
  const disabled = props.disabled === true || props.busy === true
  const background = variant === 'primary' ? colors.primary : colors.card
  const foreground =
    variant === 'primary' ? colors.primaryForeground : variant === 'destructive' ? colors.destructive : colors.foreground
  const Icon = props.icon
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.label}
      accessibilityState={{ disabled, busy: props.busy === true }}
      disabled={disabled}
      onPress={props.onPress}
      style={({ pressed }) => [
        styles.button,
        {
          backgroundColor: background,
          borderColor: variant === 'primary' ? background : colors.border,
          opacity: disabled ? 0.5 : pressed ? 0.75 : 1
        }
      ]}
    >
      <View style={styles.content}>
        {props.busy ? (
          <ActivityIndicator size="small" color={foreground} />
        ) : Icon ? (
          <Icon size={18} color={foreground} strokeWidth={2} />
        ) : null}
        <Text style={[type.label, { color: foreground }]}>{props.label}</Text>
      </View>
    </Pressable>
  )
}

const styles = StyleSheet.create({
  button: {
    minHeight: 48,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: space.lg,
    justifyContent: 'center'
  },
  content: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: space.sm }
})
