import { useHeaderHeight } from 'expo-router/react-navigation'
import type { ReactNode } from 'react'
import { KeyboardAvoidingView, StyleSheet, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { space, useTheme } from '../theme'
import { useKeyboardUp, useWindowTop } from './window-top'

/**
 * A screen with a bar at its foot that rides on the keyboard. Its body starts
 * below the header, wherever the platform puts the screen.
 */
export function KeyboardScreen(props: { children: ReactNode; footer: ReactNode }) {
  const { colors } = useTheme()
  const insets = useSafeAreaInsets()
  const header = useHeaderHeight()
  const { ref, onLayout, top } = useWindowTop()
  const keyboardUp = useKeyboardUp()
  // Until it is measured, take the screen to start below the header.
  const start = top ?? header
  return (
    <View ref={ref} onLayout={onLayout} style={[styles.fill, { backgroundColor: colors.background }]}>
      <KeyboardAvoidingView
        style={[styles.fill, { paddingTop: Math.max(0, header - start) }]}
        // Android draws edge to edge, so the window no longer shrinks for the
        // keyboard there either.
        behavior="padding"
        // The keyboard is measured from the top of the window; this view
        // starts `start` below it.
        keyboardVerticalOffset={start}
      >
        {props.children}
        {/* The keyboard covers the home indicator, so its inset goes while it is up. */}
        <View style={[styles.footer, { paddingBottom: (keyboardUp ? 0 : insets.bottom) + space.sm }]}>{props.footer}</View>
      </KeyboardAvoidingView>
    </View>
  )
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  footer: { paddingHorizontal: space.md, paddingTop: space.sm, gap: space.sm }
})
