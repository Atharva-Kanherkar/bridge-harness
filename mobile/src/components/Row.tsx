import type { LucideIcon } from 'lucide-react-native'
import { ChevronRight } from '../icons'
import type { ReactNode } from 'react'
import { Pressable, StyleSheet, View } from 'react-native'
import { space, useTheme } from '../theme'
import { AppText } from './AppText'
import type { Tone } from './status'

export function Row(props: {
  title: string
  subtitle?: string
  subtitleTone?: Tone
  icon?: LucideIcon
  leading?: ReactNode
  trailing?: ReactNode
  onPress?: () => void
  destructive?: boolean
  chevron?: boolean
}) {
  const { colors } = useTheme()
  const Icon = props.icon
  const body = (
    <View style={styles.row}>
      {props.leading ?? (Icon ? <Icon size={20} color={props.destructive ? colors.destructive : colors.mutedForeground} /> : null)}
      <View style={styles.text}>
        <AppText variant="body" tone={props.destructive ? 'destructive' : 'default'} numberOfLines={1}>
          {props.title}
        </AppText>
        {props.subtitle ? (
          <AppText variant="caption" tone={props.subtitleTone ?? 'muted'} numberOfLines={2}>
            {props.subtitle}
          </AppText>
        ) : null}
      </View>
      {props.trailing}
      {props.chevron ?? Boolean(props.onPress && !props.destructive) ? (
        <ChevronRight size={18} color={colors.mutedForeground} />
      ) : null}
    </View>
  )
  if (!props.onPress) {
    return body
  }
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.subtitle ? `${props.title}, ${props.subtitle}` : props.title}
      onPress={props.onPress}
      style={({ pressed }) => ({ backgroundColor: pressed ? colors.selection : 'transparent' })}
    >
      {body}
    </Pressable>
  )
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center', gap: space.md, paddingHorizontal: space.lg, paddingVertical: space.md, minHeight: 52 },
  text: { flex: 1, gap: 2 }
})
