// Messages the chat holds until the agent's step ends. A queue the agent
// stopped before reading can be sent at once.

import { Clock3 } from 'lucide-react-native'
import { useState } from 'react'
import { StyleSheet, View } from 'react-native'
import { AppText } from '../components/AppText'
import { failureText } from '../components/failure'
import { TextButton } from '../components/TextButton'
import { t } from '../i18n'
import { space, useTheme } from '../theme'

export function queuedText(count: number): string {
  return count === 1
    ? t('queued.one', '1 follow-up queued — sent when this step finishes')
    : t('queued.many', '{{count}} follow-ups queued — sent when this step finishes', { count })
}

export function QueuedNotice(props: { count: number; turnActive: boolean; online: boolean; onDeliver: () => Promise<void> }) {
  const { colors } = useTheme()
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  if (props.count === 0) {
    return null
  }
  const deliver = async (): Promise<void> => {
    setBusy(true)
    setProblem(null)
    try {
      await props.onDeliver()
    } catch (error) {
      setProblem(failureText(error, t('queued.deliverFailed', 'Could not deliver the queued messages. Try again.')))
    } finally {
      setBusy(false)
    }
  }
  return (
    <View style={styles.wrap}>
      <View accessibilityRole="text" style={styles.line}>
        <Clock3 size={12} color={colors.mutedForeground} />
        <AppText variant="caption" tone="muted" style={styles.text}>
          {queuedText(props.count)}
        </AppText>
        {props.turnActive ? null : (
          <TextButton label={t('queued.deliver', 'Deliver now')} disabled={busy || !props.online} onPress={() => void deliver()} />
        )}
      </View>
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
  wrap: { gap: space.xs },
  line: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: space.xs },
  text: { flexShrink: 1 }
})
