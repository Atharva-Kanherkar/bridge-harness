import { StyleSheet, TextInput, type TextInputProps } from 'react-native'
import { radius, space, type, useTheme } from '../theme'

/** A text box on a screen: its label is what a screen reader says. */
export function Field(props: { label: string; value: string; onChange: (text: string) => void } & Omit<TextInputProps, 'value' | 'onChangeText' | 'onChange'>) {
  const { colors } = useTheme()
  const { label, value, onChange, style, ...rest } = props
  return (
    <TextInput
      accessibilityLabel={label}
      placeholder={label}
      placeholderTextColor={colors.mutedForeground}
      value={value}
      onChangeText={onChange}
      {...rest}
      style={[type.body, styles.input, rest.multiline ? styles.multiline : null, { color: colors.foreground, backgroundColor: colors.muted }, style]}
    />
  )
}

const styles = StyleSheet.create({
  input: { borderRadius: radius.md, paddingHorizontal: space.md, paddingVertical: space.sm + 1 },
  multiline: { minHeight: 96, textAlignVertical: 'top', paddingTop: space.sm + 1 }
})
