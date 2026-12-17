import { Alert } from 'react-native'
import { t } from '../i18n'

/** The Keychain would not let go of the Mac's key: it is still paired. */
export function forgetFailed(macName: string): void {
  Alert.alert(
    t('forget.failed.title', 'Couldn’t forget {{name}}', { name: macName }),
    t('forget.failed.body', 'This iPhone could not delete its key for this Mac, so it is still paired. Unlock the iPhone and try again.')
  )
}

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
