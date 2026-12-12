// One Mac: how the connection is, where it reached it, and what to do when
// it cannot. Chats and the terminal arrive here next.

import { useQueryClient } from '@tanstack/react-query'
import { Stack, useLocalSearchParams, useRouter } from 'expo-router'
import { RefreshCw, ScanLine, Trash2 } from 'lucide-react-native'
import { StyleSheet, View } from 'react-native'
import { AppText } from '../../../src/components/AppText'
import { Button } from '../../../src/components/Button'
import { confirmForget, forgetFailed } from '../../../src/components/confirm-forget'
import { Group } from '../../../src/components/Group'
import { Notice } from '../../../src/components/Notice'
import { Row } from '../../../src/components/Row'
import { Screen } from '../../../src/components/Screen'
import { StatusDot } from '../../../src/components/StatusDot'
import { blockText, describeConnection } from '../../../src/components/status'
import { t } from '../../../src/i18n'
import { forgetHost } from '../../../src/query/forget-host'
import { hostRegistry } from '../../../src/services'
import { useConnectionState, useHost, useHostHealth, useNow } from '../../../src/services/hooks'
import { space } from '../../../src/theme'

function hostOf(endpoint: string): string {
  return endpoint.replace(/^wss?:\/\//, '').replace(/\/$/, '')
}

export default function HostScreen() {
  const router = useRouter()
  const queryClient = useQueryClient()
  const { hostId } = useLocalSearchParams<{ hostId: string }>()
  const host = useHost(hostId)
  const state = useConnectionState(host?.connection)
  const now = useNow(state.status === 'waiting')
  const health = useHostHealth(host, state.status === 'online')

  if (!host) {
    return (
      <Screen>
        <Notice text={t('host.missing', 'This Mac is not paired with this iPhone.')} />
        <Button label={t('host.home', 'Back to Macs')} onPress={() => router.dismissTo('/')} />
      </Screen>
    )
  }

  const status = describeConnection(state, now)
  const forget = (): void =>
    confirmForget(host.macName, () => {
      // Back to the home screen already under this one, never a second home on top.
      forgetHost(hostRegistry, queryClient, host.hostId).then(
        () => router.dismissTo('/'),
        () => forgetFailed(host.macName)
      )
    })

  return (
    <>
      <Stack.Screen options={{ title: host.macName }} />
      <Screen>
        <Group title={t('host.connection', 'Connection')}>
          <Row
            title={state.status === 'blocked' ? t('host.needsYou', 'Needs you') : status.text}
            leading={<StatusDot tone={status.tone} />}
          />
          {state.status === 'online' ? <Row title={t('host.address', 'Address')} trailing={<AppText tone="muted">{hostOf(state.endpoint)}</AppText>} /> : null}
          {state.status === 'online' ? (
            <Row
              title={t('host.version', 'Bridge on the Mac')}
              trailing={<AppText tone="muted">{health.data?.version ?? state.mac.serverVersion}</AppText>}
            />
          ) : null}
        </Group>

        {state.status === 'blocked' ? (
          <View style={styles.stack}>
            <Notice tone="destructive" text={blockText(state.reason)} />
            {state.reason === 'update_mac' || state.reason === 'update_phone' ? (
              <Button variant="secondary" icon={RefreshCw} label={t('host.tryAgain', 'Try again')} onPress={() => host.connection.reconnect()} />
            ) : (
              <Button icon={ScanLine} label={t('host.pairAgain', 'Pair again')} onPress={() => router.push('/pair-scan')} />
            )}
          </View>
        ) : null}

        {state.status === 'waiting' ? (
          <Button variant="secondary" icon={RefreshCw} label={t('host.tryNow', 'Try now')} onPress={() => host.connection.reconnect()} />
        ) : null}

        <Notice text={t('host.soon', 'Chats and terminals from this Mac will show here.')} />

        <Button variant="destructive" icon={Trash2} label={t('host.forget', 'Forget this Mac')} onPress={forget} />
      </Screen>
    </>
  )
}

const styles = StyleSheet.create({
  stack: { gap: space.md }
})
