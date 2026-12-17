import type { ReactNode } from 'react'
import { Text, type StyleProp, type TextStyle } from 'react-native'
import { mono, type, useTheme } from '../theme'
import type { Tone } from './status'

type Variant = keyof typeof type | 'mono'

export function AppText(props: {
  children: ReactNode
  variant?: Variant
  tone?: Tone | 'default'
  style?: StyleProp<TextStyle>
  numberOfLines?: number
  selectable?: boolean
}) {
  const { colors } = useTheme()
  const variant = props.variant ?? 'body'
  const tone = props.tone ?? 'default'
  const color =
    tone === 'default'
      ? colors.foreground
      : tone === 'muted'
        ? colors.mutedForeground
        : tone === 'success'
          ? colors.success
          : tone === 'warning'
            ? colors.warning
            : colors.destructive
  return (
    <Text
      style={[variant === 'mono' ? mono : type[variant], { color }, props.style]}
      {...(props.numberOfLines === undefined ? {} : { numberOfLines: props.numberOfLines })}
      selectable={props.selectable ?? false}
    >
      {props.children}
    </Text>
  )
}
