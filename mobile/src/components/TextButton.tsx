import { Pressable } from 'react-native'
import { AppText } from './AppText'
import type { Tone } from './status'

export function TextButton(props: { label: string; accessibilityLabel?: string; tone?: Tone | 'default'; disabled?: boolean; onPress: () => void }) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.accessibilityLabel ?? props.label}
      accessibilityState={{ disabled: Boolean(props.disabled) }}
      disabled={props.disabled}
      hitSlop={10}
      onPress={props.onPress}
      style={({ pressed }) => ({ opacity: props.disabled ? 0.35 : pressed ? 0.5 : 1 })}
    >
      <AppText variant="label" tone={props.tone ?? 'default'}>
        {props.label}
      </AppText>
    </Pressable>
  )
}
