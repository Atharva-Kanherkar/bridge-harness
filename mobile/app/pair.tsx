// A pairing link from the Camera app or a tap (bridge-companion://pair), or
// a code pasted by hand. Both go through the same parser as a scan.

import * as Clipboard from 'expo-clipboard'
import { useLocalSearchParams, useRouter } from 'expo-router'
import { ClipboardPaste } from 'lucide-react-native'
import { useEffect, useState } from 'react'
import { StyleSheet, TextInput, View } from 'react-native'
import { AppText } from '../src/components/AppText'
import { Button } from '../src/components/Button'
import { Notice } from '../src/components/Notice'
import { Screen } from '../src/components/Screen'
import { offerErrorText } from '../src/components/status'
import { t } from '../src/i18n'
import { decodePairingOffer, PAIRING_LINK_PREFIX } from '../src/pairing/pairing-offer'
import { pendingOffer } from '../src/pairing/pending-offer'
import { mono, radius, space, useTheme } from '../src/theme'

export default function Pair() {
  const router = useRouter()
  const { colors } = useTheme()
  const params = useLocalSearchParams<{ code?: string }>()
  const [text, setText] = useState('')
  const [error, setError] = useState<string | null>(null)

  const submit = (input: string): void => {
    const decoded = decodePairingOffer(input, Date.now())
    if (!decoded.ok) {
      setError(offerErrorText(decoded.error))
      return
    }
    pendingOffer.hold(decoded.offer)
    router.replace('/pair-confirm')
  }

  // Opened from a link: read it once and move on, so the code leaves the route.
  const linked = typeof params.code === 'string' ? params.code : null
  const [fromLink] = useState(() => (linked ? decodePairingOffer(PAIRING_LINK_PREFIX + linked, Date.now()) : null))
  useEffect(() => {
    if (fromLink?.ok) {
      pendingOffer.hold(fromLink.offer)
      router.replace('/pair-confirm')
    }
  }, [fromLink, router])
  const shownError = error ?? (fromLink && !fromLink.ok && text === '' ? offerErrorText(fromLink.error) : null)

  const paste = async (): Promise<void> => {
    const clip = (await Clipboard.getStringAsync()).trim()
    setText(clip)
    if (clip) {
      submit(clip)
    }
  }

  return (
    <Screen>
      <AppText tone="muted">
        {t('paste.body', 'On your Mac, choose Pair iPhone, then Copy link, and paste it here.')}
      </AppText>
      <View style={styles.field}>
        <TextInput
          accessibilityLabel={t('paste.field', 'Pairing code')}
          value={text}
          onChangeText={(value) => {
            setText(value)
            setError(null)
          }}
          placeholder="bridge-companion://pair?code=…"
          placeholderTextColor={colors.mutedForeground}
          autoCapitalize="none"
          autoCorrect={false}
          spellCheck={false}
          multiline
          style={[
            styles.input,
            mono,
            { color: colors.foreground, backgroundColor: colors.card, borderColor: shownError ? colors.destructive : colors.border }
          ]}
        />
        {shownError ? <Notice tone="destructive" text={shownError} /> : null}
      </View>
      <View style={styles.actions}>
        <Button
          label={t('paste.continue', 'Continue')}
          disabled={text.trim().length === 0}
          onPress={() => submit(text)}
        />
        <Button variant="secondary" icon={ClipboardPaste} label={t('paste.fromClipboard', 'Paste from clipboard')} onPress={() => void paste()} />
      </View>
    </Screen>
  )
}

const styles = StyleSheet.create({
  field: { gap: space.md },
  input: {
    minHeight: 120,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    padding: space.md,
    textAlignVertical: 'top'
  },
  actions: { gap: space.md }
})
