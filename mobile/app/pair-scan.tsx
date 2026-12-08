// Scan the Mac's QR code. The code goes through the one parser and waits in
// memory for the confirm screen; it never becomes a route param.

import { CameraView, useCameraPermissions, type BarcodeScanningResult } from 'expo-camera'
import * as Haptics from 'expo-haptics'
import { useFocusEffect, useRouter } from 'expo-router'
import { ClipboardPaste, Settings as SettingsIcon } from 'lucide-react-native'
import { useCallback, useRef, useState } from 'react'
import { Linking, StyleSheet, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { AppText } from '../src/components/AppText'
import { Button } from '../src/components/Button'
import { Notice } from '../src/components/Notice'
import { Screen } from '../src/components/Screen'
import { offerErrorText } from '../src/components/status'
import { t } from '../src/i18n'
import { decodePairingOffer } from '../src/pairing/pairing-offer'
import { pendingOffer } from '../src/pairing/pending-offer'
import { radius, space, useTheme } from '../src/theme'

export default function PairScan() {
  const router = useRouter()
  const [permission, requestPermission] = useCameraPermissions()
  const [error, setError] = useState<string | null>(null)
  const handled = useRef(false)

  useFocusEffect(
    useCallback(() => {
      handled.current = false
    }, [])
  )

  const onScanned = (result: BarcodeScanningResult): void => {
    if (handled.current) {
      return
    }
    const decoded = decodePairingOffer(result.data, Date.now())
    if (!decoded.ok) {
      setError(offerErrorText(decoded.error))
      return
    }
    handled.current = true
    pendingOffer.hold(decoded.offer)
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {})
    router.replace('/pair-confirm')
  }

  if (!permission) {
    return <Screen scroll={false}>{null}</Screen>
  }

  if (!permission.granted) {
    return (
      <Screen>
        <AppText variant="heading">{t('scan.permission.title', 'Scan the code on your Mac')}</AppText>
        <AppText tone="muted">
          {permission.canAskAgain
            ? t('scan.permission.body', 'Bridge uses the camera only to read the pairing code. Nothing is recorded.')
            : t('scan.permission.denied', 'Camera access is off for Bridge. Turn it on in Settings, or paste the code instead.')}
        </AppText>
        <View style={styles.actions}>
          {permission.canAskAgain ? (
            <Button label={t('scan.permission.allow', 'Allow camera')} onPress={() => void requestPermission()} />
          ) : (
            <Button
              icon={SettingsIcon}
              label={t('scan.permission.settings', 'Open Settings')}
              onPress={() => void Linking.openSettings()}
            />
          )}
          <Button
            variant="secondary"
            icon={ClipboardPaste}
            label={t('scan.paste', 'Paste code instead')}
            onPress={() => router.replace('/pair')}
          />
        </View>
      </Screen>
    )
  }

  return <Scanner error={error} onScanned={onScanned} onPaste={() => router.replace('/pair')} />
}

function Scanner(props: { error: string | null; onScanned: (result: BarcodeScanningResult) => void; onPaste: () => void }) {
  const { colors } = useTheme()
  const insets = useSafeAreaInsets()
  return (
    <View style={[styles.fill, { backgroundColor: '#000' }]}>
      <CameraView
        style={StyleSheet.absoluteFill}
        facing="back"
        barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
        onBarcodeScanned={props.onScanned}
      />
      <View style={styles.overlay} pointerEvents="box-none">
        <View style={[styles.frame, { borderColor: colors.primaryForeground }]} />
        <AppText style={styles.hint}>
          {t('scan.hint', 'Point at the code in Bridge on your Mac: Settings > iPhone > Pair iPhone.')}
        </AppText>
      </View>
      <View style={[styles.bottom, { paddingBottom: insets.bottom + space.lg }]}>
        {props.error ? <Notice tone="destructive" text={props.error} /> : null}
        <Button variant="secondary" icon={ClipboardPaste} label={t('scan.paste', 'Paste code instead')} onPress={props.onPaste} />
      </View>
    </View>
  )
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  actions: { gap: space.md },
  overlay: { position: 'absolute', top: 0, right: 0, bottom: 0, left: 0, alignItems: 'center', justifyContent: 'center', gap: space.xl },
  frame: { width: 240, height: 240, borderWidth: 2, borderRadius: radius.lg },
  hint: { color: '#fff', textAlign: 'center', paddingHorizontal: space.xxl },
  bottom: { position: 'absolute', left: space.lg, right: space.lg, bottom: 0, gap: space.md }
})
