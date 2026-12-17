import type { LucideIcon } from 'lucide-react-native'
import { Pressable } from 'react-native'
import { useTheme } from '../theme'

export function HeaderButton(props: { icon: LucideIcon; label: string; onPress: () => void }) {
  const { colors } = useTheme()
  const Icon = props.icon
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.label}
      hitSlop={12}
      onPress={props.onPress}
      style={({ pressed }) => ({ opacity: pressed ? 0.5 : 1, padding: 4 })}
    >
      <Icon size={22} color={colors.foreground} />
    </Pressable>
  )
}
