// A chat's usage-limit recovery, as the desktop banner says it: when Bridge
// will continue the chat, with Resume now and Cancel, or why it could not.
// Reads every 30 seconds; the chat screen mounts it again when the chat's
// status changes, which is when a limit lands or a continue turn starts.

import { limitRecoveryNotice, type AdapterDescriptor, type LimitRecoveryView } from '@bridge/shared'
import { ArrowRightLeft, Clock3, TriangleAlert, X } from 'lucide-react-native'
import { useEffect, useState } from 'react'
import { Pressable, StyleSheet, View } from 'react-native'
import { AppText } from '../../components/AppText'
import { failureText } from '../../components/failure'
import { TextButton } from '../../components/TextButton'
import { t } from '../../i18n'
import { space, useTheme } from '../../theme'
import type { MacApi } from '../../transport/rpc/methods'

export const RECOVERY_POLL_MS = 30_000

export function LimitBanner(props: {
  api: MacApi
  sessionId: string
  online: boolean
  adapters: readonly AdapterDescriptor[]
}) {
  const { colors } = useTheme()
  const { api, sessionId, online } = props
  const [view, setView] = useState<LimitRecoveryView | null>(null)
  const [now, setNow] = useState(() => new Date())
  const [busy, setBusy] = useState(false)
  const [dismissed, setDismissed] = useState<string>()
  const [problem, setProblem] = useState<string | null>(null)
  useEffect(() => {
    if (!online) {
      return
    }
    let alive = true
    const read = (): void => {
      api.limitRecovery(sessionId).then(
        (next) => {
          if (alive) {
            setView(next)
            setNow(new Date())
          }
        },
        () => {}
      )
    }
    read()
    const timer = setInterval(read, RECOVERY_POLL_MS)
    return () => {
      alive = false
      clearInterval(timer)
    }
  }, [api, sessionId, online])

  const notice = limitRecoveryNotice(view, [...props.adapters], now)
  if (!notice || !view || dismissed === `${view.state}:${view.updatedAt}`) {
    return null
  }
  const act = async (action: 'resume' | 'cancel'): Promise<void> => {
    setBusy(true)
    setProblem(null)
    try {
      setView(await api.limitRecovery(sessionId, action))
    } catch (error) {
      setProblem(
        failureText(error, action === 'resume' ? t('recovery.resumeFailed', 'Couldn’t resume this chat.') : t('recovery.cancelFailed', 'Couldn’t cancel the automatic resume.'))
      )
    } finally {
      setBusy(false)
    }
  }
  const Icon = notice.tone === 'problem' ? TriangleAlert : notice.tone === 'switched' ? ArrowRightLeft : Clock3
  const dismissible = notice.tone === 'problem' || notice.tone === 'switched'
  return (
    <View style={styles.wrap}>
      <View style={styles.line}>
        <Icon size={13} color={colors.mutedForeground} />
        <View accessibilityRole="text" style={styles.text}>
          <AppText variant="caption" tone="muted">
            {notice.text}
          </AppText>
        </View>
        {dismissible ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t('recovery.dismiss', 'Dismiss')}
            hitSlop={10}
            onPress={() => setDismissed(`${view.state}:${view.updatedAt}`)}
          >
            <X size={14} color={colors.mutedForeground} />
          </Pressable>
        ) : null}
      </View>
      {notice.actionable ? (
        <View style={styles.actions}>
          <TextButton label={t('recovery.resume', 'Resume now')} disabled={busy || !online} onPress={() => void act('resume')} />
          <TextButton label={t('recovery.cancel', 'Cancel')} tone="muted" disabled={busy || !online} onPress={() => void act('cancel')} />
        </View>
      ) : null}
      {problem ? (
        <View accessibilityRole="alert">
          <AppText variant="caption" tone="destructive">
            {problem}
          </AppText>
        </View>
      ) : null}
    </View>
  )
}

const styles = StyleSheet.create({
  wrap: { gap: space.xs, paddingHorizontal: space.xs },
  line: { flexDirection: 'row', alignItems: 'flex-start', gap: space.xs },
  text: { flex: 1 },
  actions: { flexDirection: 'row', justifyContent: 'center', gap: space.lg }
})
