// The small pieces the composer's controls are built from.

import type { LucideIcon } from 'lucide-react-native'
import { Check, ChevronDown } from '../../icons'
import type { ReactNode } from 'react'
import { Pressable, StyleSheet, Switch, View } from 'react-native'
import { AppText } from '../../components/AppText'
import { radius, space, useTheme } from '../../theme'

/** A pill under the message box that opens a control. */
export function Chip(props: {
  label: string
  accessibilityLabel?: string
  icon?: LucideIcon
  leading?: ReactNode
  disabled?: boolean
  menu?: boolean
  onPress: () => void
}) {
  const { colors } = useTheme()
  const Icon = props.icon
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.accessibilityLabel ?? props.label}
      accessibilityState={{ disabled: props.disabled === true }}
      disabled={props.disabled}
      hitSlop={4}
      onPress={props.onPress}
      style={({ pressed }) => [
        styles.chip,
        { borderColor: colors.border, opacity: props.disabled ? 0.45 : pressed ? 0.6 : 1 }
      ]}
    >
      {props.leading ?? (Icon ? <Icon size={15} color={colors.mutedForeground} /> : null)}
      {props.label ? (
        <AppText variant="caption" numberOfLines={1} style={styles.chipText}>
          {props.label}
        </AppText>
      ) : null}
      {props.menu === false ? null : <ChevronDown size={12} color={colors.mutedForeground} />}
    </Pressable>
  )
}

/** One choice of several: a row with a check on the chosen one. */
export function Pick(props: {
  label: string
  detail?: string | undefined
  on: boolean
  disabled?: boolean
  leading?: ReactNode
  /**
   * A control of its own beside the check, such as a favorite star. It sits
   * outside the row's Pressable: iOS hides a button nested in an accessible
   * element from VoiceOver.
   */
  action?: ReactNode
  onPress: () => void
}) {
  const { colors } = useTheme()
  const row = (
    <Pressable
      accessibilityRole="radio"
      accessibilityLabel={props.label}
      accessibilityState={{ checked: props.on, disabled: props.disabled === true }}
      disabled={props.disabled}
      onPress={props.onPress}
      style={({ pressed }) => [
        styles.row,
        { backgroundColor: pressed ? colors.selection : 'transparent', opacity: props.disabled ? 0.45 : 1 }
      ]}
    >
      {props.leading}
      <View style={styles.text}>
        <AppText variant="body" numberOfLines={1}>
          {props.label}
        </AppText>
        {props.detail ? (
          <AppText variant="caption" tone="muted" numberOfLines={3}>
            {props.detail}
          </AppText>
        ) : null}
      </View>
      {props.action ? <View style={styles.actionSpace} /> : null}
      <View style={styles.check}>{props.on ? <Check size={18} color={colors.foreground} /> : null}</View>
    </Pressable>
  )
  if (!props.action) {
    return row
  }
  return (
    <View>
      {row}
      <View style={styles.action}>{props.action}</View>
    </View>
  )
}

/** A setting that is on or off. */
export function Toggle(props: {
  label: string
  detail?: string | undefined
  on: boolean
  disabled?: boolean
  onChange: (on: boolean) => void
}) {
  return (
    <View style={styles.row}>
      <View style={styles.text}>
        <AppText variant="body" numberOfLines={2}>
          {props.label}
        </AppText>
        {props.detail ? (
          <AppText variant="caption" tone="muted" numberOfLines={3}>
            {props.detail}
          </AppText>
        ) : null}
      </View>
      <Switch
        accessibilityLabel={props.label}
        value={props.on}
        disabled={props.disabled === true}
        onValueChange={props.onChange}
      />
    </View>
  )
}

/** A short line of text inside a group: a reason, an empty list, a failure. */
export function Note(props: { text: string; tone?: 'muted' | 'destructive' }) {
  return (
    <View style={styles.note} accessibilityRole={props.tone === 'destructive' ? 'alert' : undefined}>
      <AppText variant="caption" tone={props.tone ?? 'muted'}>
        {props.text}
      </AppText>
    </View>
  )
}

const styles = StyleSheet.create({
  chip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.xs,
    height: 32,
    paddingHorizontal: space.sm,
    borderRadius: radius.lg,
    borderWidth: StyleSheet.hairlineWidth,
    flexShrink: 1,
    minWidth: 0
  },
  chipText: { flexShrink: 1 },
  row: { flexDirection: 'row', alignItems: 'center', gap: space.md, paddingHorizontal: space.lg, paddingVertical: space.md, minHeight: 52 },
  text: { flex: 1, gap: 2 },
  check: { width: 18 },
  actionSpace: { width: 18 },
  action: { position: 'absolute', top: 0, bottom: 0, right: space.lg + 18 + space.md, justifyContent: 'center' },
  note: { paddingHorizontal: space.lg, paddingVertical: space.md }
})
