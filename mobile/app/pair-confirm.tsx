// Confirm before the first connect: which Mac, its key fingerprint, and
// how long the code has left. Pairing signs in once with the code's ticket.

import * as Haptics from 'expo-haptics'
import { useRouter } from 'expo-router'
import { Laptop, ScanLine } from 'lucide-react-native'
import { useEffect, useState } from 'react'
import { StyleSheet, View } from 'react-native'
import { AppText } from '../src/components/AppText'
import { Button } from '../src/components/Button'
import { Group } from '../src/components/Group'
import { Notice } from '../src/components/Notice'
import { Row } from '../src/components/Row'
import { Screen } from '../src/components/Screen'
import { pairErrorText } from '../src/components/status'
import { hostIdFor } from '../src/host-credentials/credential'
import { t } from '../src/i18n'
import { hostKeyFingerprint } from '../src/pairing/fingerprint'
import { pairWithOffer } from '../src/pairing/pair'
import { offerHostKey, type PairingOffer } from '../src/pairing/pairing-offer'
import { pendingOffer } from '../src/pairing/pending-offer'
import { connectionLog, deviceName, hostRegistry } from '../src/services'
import { useHost, useNow } from '../src/services/hooks'
import { radius, space, useTheme } from '../src/theme'
import { dialWebSocket } from '../src/transport/connection/wire'

function remaining(expiresAt: number, now: number): string {
  const seconds = Math.max(0, Math.ceil((expiresAt - now) / 1000))
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}

function hostOf(endpoint: string): string {
  return endpoint.replace(/^wss?:\/\//, '').replace(/\/$/, '')
}

export default function PairConfirm() {
  const router = useRouter()
  const [offer] = useState<PairingOffer | null>(() => pendingOffer.peek(Date.now()))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const now = useNow(offer !== null && !busy)

  // Leaving this screen drops the code: it is never kept for later.
  useEffect(() => () => pendingOffer.drop(), [])

  const hostKey = offer ? offerHostKey(offer) : null
  const alreadyPaired = useHost(hostKey ? hostIdFor(hostKey) : '')
  if (!offer || !hostKey) {
    return (
      <Screen>
        <Notice tone="warning" text={t('confirm.gone', 'This code is no longer here. Scan it again.')} />
        <Button icon={ScanLine} label={t('home.scan', 'Scan code')} onPress={() => router.replace('/pair-scan')} />
      </Screen>
    )
  }

  const hostId = hostIdFor(hostKey)
  const expired = offer.expiresAt <= now

  const pair = async (): Promise<void> => {
    setBusy(true)
    setError(null)
    const result = await pairWithOffer({
      offer,
      deviceName,
      dial: dialWebSocket,
      log: (event, detail) => connectionLog.add(hostId, event, detail)
    })
    if (!result.ok) {
      setBusy(false)
      setError(pairErrorText(result.error))
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error).catch(() => {})
      return
    }
    try {
      await hostRegistry.add(result.credential)
    } catch (saveError) {
      connectionLog.add(hostId, 'credential_unsaved', saveError instanceof Error ? saveError.message : String(saveError))
      setBusy(false)
      setError(t('confirm.saveFailed', 'Paired, but this phone could not save it. Unlock it and pair again with a new code.'))
      return
    }
    pendingOffer.drop()
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {})
    // The Mac lands one Back from the list, whatever was open when the link
    // came in: never a second Mac screen on top of the first.
    router.dismissTo('/')
    router.push({ pathname: '/h/[hostId]', params: { hostId } })
  }

  return (
    <ConfirmBody
      offer={offer}
      fingerprint={hostKeyFingerprint(hostKey)}
      countdown={expired ? null : remaining(offer.expiresAt, now)}
      alreadyPaired={alreadyPaired !== undefined}
      busy={busy}
      error={error}
      onPair={() => void pair()}
      onCancel={() => router.back()}
    />
  )
}

function ConfirmBody(props: {
  offer: PairingOffer
  fingerprint: string
  countdown: string | null
  alreadyPaired: boolean
  busy: boolean
  error: string | null
  onPair: () => void
  onCancel: () => void
}) {
  const { colors } = useTheme()
  return (
    <Screen>
      <View style={styles.hero}>
        <View style={[styles.badge, { backgroundColor: colors.muted, borderColor: colors.border }]}>
          <Laptop size={28} color={colors.foreground} strokeWidth={1.75} />
        </View>
        <AppText variant="title" style={styles.center} numberOfLines={2}>
          {props.offer.macName}
        </AppText>
        <AppText tone="muted" style={styles.center}>
          {props.countdown
            ? t('confirm.expires', 'Code expires in {{time}}', { time: props.countdown })
            : t('confirm.expired', 'This code expired. Make a new one on your Mac.')}
        </AppText>
      </View>
      <Group
        title={t('confirm.details', 'This Mac')}
        footer={t('confirm.footer', 'Bridge talks to this Mac directly on your network, end to end encrypted, and only to a Mac with this key.')}
      >
        <Row
          title={t('confirm.fingerprint', 'Key fingerprint')}
          trailing={
            <AppText variant="mono" tone="muted" selectable>
              {props.fingerprint}
            </AppText>
          }
        />
        <Row
          title={t('confirm.addresses', 'Addresses')}
          subtitle={props.offer.endpoints.map(hostOf).join('\n')}
        />
      </Group>
      {props.alreadyPaired ? (
        <Notice text={t('confirm.alreadyPaired', 'This phone is already paired with this Mac. Pairing again replaces it.')} />
      ) : null}
      {props.error ? <Notice tone="destructive" text={props.error} /> : null}
      <View style={styles.actions}>
        <Button
          label={props.busy ? t('confirm.pairing', 'Pairing') : t('confirm.pair', 'Pair')}
          busy={props.busy}
          disabled={props.countdown === null}
          onPress={props.onPair}
        />
        <Button variant="secondary" label={t('confirm.cancel', 'Cancel')} disabled={props.busy} onPress={props.onCancel} />
      </View>
    </Screen>
  )
}

const styles = StyleSheet.create({
  hero: { alignItems: 'center', gap: space.sm, paddingTop: space.lg },
  badge: {
    width: 64,
    height: 64,
    borderRadius: radius.lg,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: space.sm
  },
  center: { textAlign: 'center' },
  actions: { gap: space.md }
})
