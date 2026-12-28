// Guidance into a running worker. What you type amends the task its
// orchestrator gave it; it does not start a conversation, so a worker that has
// reported shows why the box is gone instead.

import type { Session } from '@bridge/shared'
import { Navigation } from 'lucide-react-native'
import { useState } from 'react'
import { ActivityIndicator, Pressable, StyleSheet, TextInput, View } from 'react-native'
import { AppText } from '../components/AppText'
import { failureText } from '../components/failure'
import { t } from '../i18n'
import { space, type, useTheme } from '../theme'
import type { WorkerRuntime } from '../transport/rpc/methods'

export type SteerState = 'steerable' | 'starting' | 'finished'
type SessionStatus = Session['status']

const LIVE: readonly SessionStatus[] = ['working', 'waiting', 'ready']
const STARTING: readonly SessionStatus[] = ['starting', 'resuming', 'restored']

/** Mirrors the Mac's gate (`session_input::worker_steer_gate`), so the box is not offered for a steer it would refuse. */
export function steerState(status: SessionStatus | undefined, worker: WorkerRuntime | null): SteerState {
  if (worker?.resultStatus === 'reported') {
    return 'finished'
  }
  if (status && LIVE.includes(status)) {
    return worker?.lifecycleState === 'checkpointing' ? 'starting' : 'steerable'
  }
  return status && (STARTING.includes(status) || status === 'checkpointing') ? 'starting' : 'finished'
}

export function SteerComposer(props: { state: SteerState; online: boolean; onSteer: (text: string) => Promise<void> }) {
  const { colors } = useTheme()
  const [draft, setDraft] = useState('')
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  if (props.state === 'starting') {
    return (
      <View accessibilityRole="text" style={styles.status}>
        <ActivityIndicator size="small" color={colors.mutedForeground} />
        <AppText variant="caption" tone="muted" style={styles.grow}>
          {t('steer.starting', 'Starting up. You can steer this worker once it is running.')}
        </AppText>
      </View>
    )
  }
  if (props.state === 'finished') {
    return (
      <View accessibilityRole="text" style={styles.status}>
        <AppText variant="caption" tone="muted" style={styles.grow}>
          {t('steer.finished', 'This worker has finished. Its typed result is final, so ask the orchestrator for a follow-up.')}
        </AppText>
      </View>
    )
  }
  const label = t('steer.label', 'Steer this worker…')
  const ready = draft.trim() !== '' && !busy && props.online
  const send = (): void => {
    const sent = draft
    const text = sent.trim()
    if (!text || busy) {
      return
    }
    setDraft('')
    setBusy(true)
    setFailure(null)
    props
      .onSteer(text)
      .catch((cause: unknown) => {
        setDraft((current) => (current ? `${sent}\n${current}` : sent))
        setFailure(failureText(cause, t('steer.failed', "Couldn't send that to the agent. Try again.")))
      })
      .finally(() => setBusy(false))
  }
  return (
    <View style={styles.wrap}>
      <View style={[styles.box, { backgroundColor: colors.card, borderColor: colors.border }]}>
        <TextInput
          value={draft}
          onChangeText={setDraft}
          placeholder={label}
          placeholderTextColor={colors.mutedForeground}
          accessibilityLabel={label}
          multiline
          style={[type.body, styles.input, { color: colors.foreground }]}
        />
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t('steer.send', 'Steer')}
          accessibilityState={{ disabled: !ready, busy }}
          disabled={!ready}
          onPress={send}
          style={({ pressed }) => [
            styles.button,
            { backgroundColor: ready || busy ? colors.primary : 'transparent', opacity: pressed ? 0.75 : ready || busy ? 1 : 0.5 }
          ]}
        >
          {busy ? (
            <ActivityIndicator size="small" color={colors.primaryForeground} />
          ) : (
            <Navigation size={14} color={ready ? colors.primaryForeground : colors.mutedForeground} />
          )}
          <AppText variant="label" style={{ color: ready || busy ? colors.primaryForeground : colors.mutedForeground }}>
            {t('steer.send', 'Steer')}
          </AppText>
        </Pressable>
      </View>
      <AppText variant="caption" tone="muted" style={styles.note}>
        {t('steer.note', 'Amends its task, mid-turn where supported, otherwise next turn.')}
      </AppText>
      {failure ? (
        <View accessibilityRole="alert">
          <AppText variant="caption" tone="destructive" style={styles.note}>
            {failure}
          </AppText>
        </View>
      ) : null}
    </View>
  )
}

const styles = StyleSheet.create({
  wrap: { gap: space.xs },
  status: { flexDirection: 'row', alignItems: 'center', gap: space.sm, paddingHorizontal: space.sm, paddingVertical: space.sm },
  grow: { flex: 1 },
  box: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    gap: space.xs,
    borderRadius: 22,
    borderWidth: StyleSheet.hairlineWidth,
    paddingLeft: space.sm,
    paddingRight: space.xs,
    paddingVertical: space.xs
  },
  input: { flex: 1, maxHeight: 112, minHeight: 36, paddingHorizontal: space.sm, paddingTop: space.sm, paddingBottom: space.xs },
  button: { flexDirection: 'row', alignItems: 'center', gap: space.xs, height: 36, paddingHorizontal: space.md, borderRadius: 18 },
  note: { paddingHorizontal: space.sm }
})
