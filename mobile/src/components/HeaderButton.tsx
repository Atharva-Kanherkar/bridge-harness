import type { LucideIcon } from 'lucide-react-native'
import { Pressable } from 'react-native'
import { useTheme } from '../theme'

export function HeaderButton(props: { icon: LucideIcon; label: string; onPress: () => void; disabled?: boolean; on?: boolean }) {
  const { colors } = useTheme()
  const Icon = props.icon
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.label}
      accessibilityState={{ disabled: props.disabled === true, selected: props.on }}
      disabled={props.disabled}
      hitSlop={12}
      onPress={props.onPress}
      style={({ pressed }) => ({ opacity: props.disabled ? 0.35 : pressed ? 0.5 : 1, padding: 4 })}
    >
      <Icon size={22} color={props.on ? colors.primary : colors.foreground} />
    </Pressable>
  )
}
