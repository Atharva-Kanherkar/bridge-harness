// The small controls on a message and its blocks: an icon that does one thing,
// and Copy that ticks once the words are on the clipboard.

import * as Clipboard from 'expo-clipboard'
import type { LucideIcon } from 'lucide-react-native'
import { useEffect, useRef, useState } from 'react'
import { Pressable, StyleSheet } from 'react-native'
import { AppText } from '../../components/AppText'
import { tapped } from '../../platform/haptics'
import { radius, space, useTheme } from '../../theme'

const COPIED_MS = 1500

/** Copies, then says so for a moment. */
export function useCopy(): { copied: boolean; copy: (text: string) => void } {
  const [copied, setCopied] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => () => clearTimeout(timer.current), [])
  const copy = (text: string): void => {
    void Clipboard.setStringAsync(text).then(() => {
      tapped()
      setCopied(true)
      clearTimeout(timer.current)
      timer.current = setTimeout(() => setCopied(false), COPIED_MS)
    })
  }
  return { copied, copy }
}

/** One action: an icon, with its name for VoiceOver and TalkBack; `label` also writes the name beside it. */
export function IconAction(props: {
  icon: LucideIcon
  name: string
  label?: string
  tone?: 'muted' | 'destructive'
  disabled?: boolean
  onPress: () => void
}) {
  const { colors } = useTheme()
  const Icon = props.icon
  const color = props.tone === 'destructive' ? colors.destructive : colors.mutedForeground
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.name}
      accessibilityState={{ disabled: props.disabled === true }}
      disabled={props.disabled}
      hitSlop={6}
      onPress={props.onPress}
      style={({ pressed }) => [
        styles.action,
        { backgroundColor: pressed ? colors.selection : 'transparent', opacity: props.disabled ? 0.4 : 1 }
      ]}
    >
      <Icon size={15} color={color} />
      {props.label ? (
        <AppText variant="caption" tone={props.tone ?? 'muted'}>
          {props.label}
        </AppText>
      ) : null}
    </Pressable>
  )
}

const styles = StyleSheet.create({
  action: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.xs,
    minWidth: 32,
    minHeight: 32,
    justifyContent: 'center',
    paddingHorizontal: space.sm - 2,
    borderRadius: radius.sm
  }
})
