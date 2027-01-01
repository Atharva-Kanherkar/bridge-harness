// Above an incognito chat: what is kept, and the way to end it (the desktop's
// IncognitoNotice).

import { INCOGNITO_TEXT, harnessKeepsLine } from '@bridge/shared'
import { HatGlasses } from 'lucide-react-native'
import { StyleSheet, View } from 'react-native'
import { AppText } from '../components/AppText'
import { TextButton } from '../components/TextButton'
import { t } from '../i18n'
import { radius, space, useTheme } from '../theme'

export function IncognitoNotice(props: { harness: string; busy?: boolean; onEnd: () => void }) {
  const { colors } = useTheme()
  return (
    <View accessibilityRole="summary" style={[styles.notice, { backgroundColor: colors.muted, borderColor: colors.border }]}>
      <HatGlasses size={16} color={colors.mutedForeground} />
      <AppText variant="caption" tone="muted" style={styles.text}>
        {`${t('incognito.notice', INCOGNITO_TEXT.notice)} ${harnessKeepsLine(props.harness)}`}
      </AppText>
      <TextButton label={t('incognito.end', INCOGNITO_TEXT.end)} disabled={props.busy === true} onPress={props.onEnd} />
    </View>
  )
}

const styles = StyleSheet.create({
  notice: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.sm,
    marginHorizontal: space.lg,
    marginTop: space.sm,
    paddingHorizontal: space.md,
    paddingVertical: space.sm,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth
  },
  text: { flex: 1 }
})
