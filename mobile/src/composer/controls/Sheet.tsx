// A sheet that slides up over the chat for one of the composer's controls.

import type { ReactNode } from 'react'
import { Modal, Platform, ScrollView, StyleSheet, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { AppText } from '../../components/AppText'
import { TextButton } from '../../components/TextButton'
import { t } from '../../i18n'
import { space, useTheme } from '../../theme'

export function Sheet(props: { title: string; visible: boolean; onClose: () => void; children: ReactNode }) {
  const { colors } = useTheme()
  const insets = useSafeAreaInsets()
  // iOS draws a page sheet below the status bar; Android's modal is the whole window.
  const top = Platform.OS === 'ios' ? 0 : insets.top
  return (
    <Modal visible={props.visible} animationType="slide" presentationStyle="pageSheet" onRequestClose={props.onClose}>
      <View style={[styles.sheet, { backgroundColor: colors.background, paddingTop: top }]}>
        <View style={[styles.header, { borderColor: colors.border }]}>
          <AppText variant="heading" style={styles.title} numberOfLines={1}>
            {props.title}
          </AppText>
          <TextButton label={t('sheet.done', 'Done')} onPress={props.onClose} />
        </View>
        <ScrollView
          contentContainerStyle={[styles.body, { paddingBottom: insets.bottom + space.xl }]}
          keyboardShouldPersistTaps="handled"
        >
          {props.children}
        </ScrollView>
      </View>
    </Modal>
  )
}

const styles = StyleSheet.create({
  sheet: { flex: 1 },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.md,
    paddingHorizontal: space.lg,
    paddingVertical: space.md,
    borderBottomWidth: StyleSheet.hairlineWidth
  },
  title: { flex: 1 },
  body: { padding: space.lg, gap: space.xl }
})
