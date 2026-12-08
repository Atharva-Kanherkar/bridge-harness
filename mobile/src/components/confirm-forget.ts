import { Alert } from 'react-native'
import { t } from '../i18n'

/** Ask before forgetting a Mac; the key for it is gone afterwards. */
export function confirmForget(macName: string, onForget: () => void): void {
  Alert.alert(
    t('forget.title', 'Forget {{name}}?', { name: macName }),
    t('forget.body', 'This iPhone stops connecting to it. To connect again, pair with a new code from the Mac.'),
    [
      { text: t('forget.cancel', 'Cancel'), style: 'cancel' },
      { text: t('forget.confirm', 'Forget'), style: 'destructive', onPress: onForget }
    ]
  )
}
