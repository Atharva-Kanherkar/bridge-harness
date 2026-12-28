// What a screen shows before its first read lands, when a read fails, and
// when the Mac is away.

import { ActivityIndicator, StyleSheet, View } from 'react-native'
import { Button } from '../components/Button'
import { Notice } from '../components/Notice'
import { t } from '../i18n'
import { space } from '../theme'
import type { MacRead } from './read'

/** Null once there is data to show; a failure after that is the screen's to show. */
export function ReadState(props: { read: Pick<MacRead<unknown>, 'data' | 'failure' | 'reload'>; online: boolean; loading: string }) {
  const { read } = props
  if (read.data !== undefined) {
    return null
  }
  if (read.failure) {
    return (
      <View style={styles.box}>
        <Notice tone="destructive" text={read.failure} />
        <Button variant="secondary" label={t('host.tryAgain', 'Try again')} disabled={!props.online} onPress={() => void read.reload()} />
      </View>
    )
  }
  if (!props.online) {
    return (
      <View style={styles.box}>
        <Notice text={t('places.offline', 'Connect to your Mac to see this.')} />
      </View>
    )
  }
  return <ActivityIndicator style={styles.box} accessibilityLabel={props.loading} />
}

const styles = StyleSheet.create({ box: { padding: space.xl, gap: space.lg } })
