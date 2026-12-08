import { Pressable } from 'react-native'
import { AppText } from './AppText'
import type { Tone } from './status'

export function TextButton(props: { label: string; accessibilityLabel?: string; tone?: Tone | 'default'; onPress: () => void }) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.accessibilityLabel ?? props.label}
      hitSlop={10}
      onPress={props.onPress}
      style={({ pressed }) => ({ opacity: pressed ? 0.5 : 1 })}
    >
      <AppText variant="label" tone={props.tone ?? 'default'}>
        {props.label}
      </AppText>
    </Pressable>
  )
}
