// Home: the paired Macs and how each one is doing.

import { Stack, useRouter } from 'expo-router'
import { ClipboardPaste, Laptop, Plus, ScanLine, Settings } from 'lucide-react-native'
import { StyleSheet, View } from 'react-native'
import { AppText } from '../src/components/AppText'
import { Button } from '../src/components/Button'
import { Group } from '../src/components/Group'
import { HeaderButton } from '../src/components/HeaderButton'
import { Row } from '../src/components/Row'
import { Screen } from '../src/components/Screen'
import { StatusDot } from '../src/components/StatusDot'
import { describeConnection } from '../src/components/status'
import { t } from '../src/i18n'
import { useConnectionState, useHosts, useNow } from '../src/services/hooks'
import { radius, space, useTheme } from '../src/theme'
import type { HostEntry } from '../src/transport/hosts/host-registry'

export default function Home() {
  const router = useRouter()
  const hosts = useHosts()
  return (
    <>
      <Stack.Screen
        options={{
          headerRight: () => (
            <HeaderButton icon={Settings} label={t('home.settings', 'Settings')} onPress={() => router.push('/settings')} />
          )
        }}
      />
      <Screen>
        {hosts.length === 0 ? (
          <EmptyHome />
        ) : (
          <>
            <Group title={t('home.macs', 'Macs')}>
              {hosts.map((host) => (
                <HostRow key={host.hostId} host={host} />
              ))}
            </Group>
            <Button
              variant="secondary"
              icon={Plus}
              label={t('home.pairAnother', 'Pair another Mac')}
              onPress={() => router.push('/pair-scan')}
            />
          </>
        )}
      </Screen>
    </>
  )
}

function HostRow(props: { host: HostEntry }) {
  const router = useRouter()
  const { colors } = useTheme()
  const state = useConnectionState(props.host.connection)
  const now = useNow(state.status === 'waiting')
  const status = describeConnection(state, now)
  return (
    <Row
      title={props.host.macName}
      subtitle={status.text}
      subtitleTone={status.tone === 'success' ? 'muted' : status.tone}
      leading={<Laptop size={22} color={colors.mutedForeground} />}
      trailing={<StatusDot tone={status.tone} />}
      onPress={() => router.push({ pathname: '/h/[hostId]', params: { hostId: props.host.hostId } })}
    />
  )
}

function EmptyHome() {
  const router = useRouter()
  const { colors } = useTheme()
  return (
    <View style={styles.empty}>
      <View style={[styles.badge, { backgroundColor: colors.muted, borderColor: colors.border }]}>
        <Laptop size={32} color={colors.foreground} strokeWidth={1.75} />
      </View>
      <View style={styles.copy}>
        <AppText variant="title" style={styles.center}>
          {t('home.empty.title', 'Pair with your Mac')}
        </AppText>
        <AppText tone="muted" style={styles.center}>
          {t(
            'home.empty.body',
            'On your Mac, open Bridge, go to Settings > iPhone, turn on Control from your iPhone, then choose Pair iPhone.'
          )}
        </AppText>
      </View>
      <View style={styles.actions}>
        <Button icon={ScanLine} label={t('home.scan', 'Scan code')} onPress={() => router.push('/pair-scan')} />
        <Button
          variant="secondary"
          icon={ClipboardPaste}
          label={t('home.paste', 'Paste code')}
          onPress={() => router.push('/pair')}
        />
      </View>
    </View>
  )
}

const styles = StyleSheet.create({
  empty: { alignItems: 'center', gap: space.xl, paddingTop: space.xxl },
  badge: {
    width: 72,
    height: 72,
    borderRadius: radius.lg,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center'
  },
  copy: { gap: space.sm, paddingHorizontal: space.md },
  center: { textAlign: 'center' },
  actions: { alignSelf: 'stretch', gap: space.md }
})
