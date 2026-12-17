import { useHeaderHeight } from 'expo-router/react-navigation'
import type { ReactNode } from 'react'
import { KeyboardAvoidingView, Platform, StyleSheet, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { space, useTheme } from '../theme'

/** A screen with a bar at its foot that rides on the keyboard. */
export function KeyboardScreen(props: { children: ReactNode; footer: ReactNode }) {
  const { colors } = useTheme()
  const insets = useSafeAreaInsets()
  const header = useHeaderHeight()
  return (
    <View style={[styles.fill, { backgroundColor: colors.background }]}>
      <KeyboardAvoidingView
        style={styles.fill}
        {...(Platform.OS === 'ios' ? { behavior: 'padding' as const } : {})}
        // The keyboard is measured from the top of the window, the native
        // header included. The footer already clears the home indicator,
        // which the keyboard covers.
        keyboardVerticalOffset={header - insets.bottom}
      >
        {props.children}
        <View style={[styles.footer, { paddingBottom: insets.bottom + space.sm }]}>{props.footer}</View>
      </KeyboardAvoidingView>
    </View>
  )
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  footer: { paddingHorizontal: space.md, paddingTop: space.sm, gap: space.sm }
})
