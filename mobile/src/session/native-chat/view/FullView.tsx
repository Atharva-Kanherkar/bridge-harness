// A diagram or a page, full screen over the chat, with its title and Done.

import type { ReactNode } from 'react'
import { Linking, Modal, StyleSheet, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { WebView, type WebViewNavigation } from 'react-native-webview'
import { AppText } from '../../../components/AppText'
import { TextButton } from '../../../components/TextButton'
import { t } from '../../../i18n'
import { space, useTheme } from '../../../theme'

export function FullView(props: { title: string; visible: boolean; onClose: () => void; children: ReactNode }) {
  const { colors } = useTheme()
  const insets = useSafeAreaInsets()
  return (
    <Modal visible={props.visible} animationType="slide" presentationStyle="fullScreen" onRequestClose={props.onClose}>
      <View style={[styles.fill, { backgroundColor: colors.background, paddingTop: insets.top, paddingBottom: insets.bottom }]}>
        <View style={[styles.header, { borderColor: colors.border }]}>
          <AppText variant="heading" style={styles.fill} numberOfLines={1}>
            {props.title}
          </AppText>
          <TextButton label={t('sheet.done', 'Done')} onPress={props.onClose} />
        </View>
        <View style={styles.fill}>{props.children}</View>
      </View>
    </Modal>
  )
}

/** A link the page follows opens in the phone's browser, never inside the page. */
function leave(request: WebViewNavigation): boolean {
  if (/^https?:/i.test(request.url)) {
    void Linking.openURL(request.url).catch(() => {})
    return false
  }
  return request.url === 'about:blank' || request.url.startsWith('data:')
}

/** The page itself. */
export function PageFrame(props: { html: string; label: string }) {
  const { colors } = useTheme()
  return (
    <WebView
      accessibilityLabel={props.label}
      source={{ html: props.html }}
      originWhitelist={['about:blank']}
      onShouldStartLoadWithRequest={leave}
      javaScriptEnabled
      setSupportMultipleWindows={false}
      style={[styles.fill, { backgroundColor: colors.background }]}
    />
  )
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.md,
    paddingHorizontal: space.lg,
    paddingVertical: space.md,
    borderBottomWidth: StyleSheet.hairlineWidth
  }
})
