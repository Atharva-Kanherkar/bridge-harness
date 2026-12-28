import type { ReactNode } from 'react'
import { ScrollView, StyleSheet, View } from 'react-native'
import { space, useTheme } from '../theme'

/** A screen's scrolling body under the native header. */
export function Screen(props: { children: ReactNode; scroll?: boolean }) {
  const { colors } = useTheme()
  if (props.scroll === false) {
    return <View style={[styles.fill, { backgroundColor: colors.background }]}>{props.children}</View>
  }
  return (
    <ScrollView
      style={[styles.fill, { backgroundColor: colors.background }]}
      contentContainerStyle={styles.content}
      contentInsetAdjustmentBehavior="automatic"
      automaticallyAdjustKeyboardInsets
      keyboardDismissMode="on-drag"
      keyboardShouldPersistTaps="handled"
    >
      {props.children}
    </ScrollView>
  )
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  content: { padding: space.lg, gap: space.xl, paddingBottom: space.xxl * 2 }
})
