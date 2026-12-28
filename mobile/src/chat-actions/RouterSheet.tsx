// The learning router of a chat's project (the desktop's RouterSettingsDialog):
// what the latest learning run found, Run learning now, and Approve or Cancel
// its candidate. The router's preferences, schedule and rollback are the
// Mac's settings, and stay there.

import type { LearningRun } from '@bridge/shared'
import { useQuery } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { ActivityIndicator, StyleSheet, View } from 'react-native'
import { AppText } from '../components/AppText'
import { Button } from '../components/Button'
import { failureText } from '../components/failure'
import { Notice } from '../components/Notice'
import { Sheet } from '../composer/controls/Sheet'
import { t } from '../i18n'
import { hostKeys } from '../query/keys'
import { radius, space, useTheme } from '../theme'
import type { HostConnection } from '../transport/connection/host-connection'
import type { MacApi } from '../transport/rpc/methods'

type Api = Pick<MacApi, 'learningState' | 'runLearning' | 'approveLearning' | 'cancelLearning'>

/** Each figure of a run's report, in words. */
export function runFigures(run: LearningRun): { label: string; value: string }[] {
  const report = run.report
  if (!report) {
    return []
  }
  const policy = report.candidatePolicyVersion
    ? `v${report.basePolicyVersion} → v${report.candidatePolicyVersion} · ${run.promotionStatus.replaceAll('_', ' ')}`
    : t('router.unchanged', 'v{{version}} → unchanged', { version: report.basePolicyVersion })
  return [
    { label: t('router.evidence', 'Evidence'), value: t('router.runs', '{{count}} runs · #{{boundary}}', { count: report.evidenceCount, boundary: report.evidenceBoundary }) },
    { label: t('router.quality', 'Quality'), value: report.qualityBps == null ? t('router.unknown', 'Unknown') : `${(report.qualityBps / 100).toFixed(0)}%` },
    {
      label: t('router.replay', 'Replay'),
      value: report.replayPassed == null ? t('router.notRun', 'Not run') : report.replayPassed ? t('router.passed', 'Passed') : t('router.blocked', 'Blocked')
    },
    { label: t('router.policy', 'Policy'), value: policy }
  ]
}

export function RouterSheet(props: { hostId: string; api: Api; connection: HostConnection; workspaceId: string; online: boolean; onClose: () => void }) {
  const { colors } = useTheme()
  const { api, workspaceId } = props
  const state = useQuery({
    queryKey: hostKeys.learningState(props.hostId, workspaceId),
    queryFn: () => api.learningState(workspaceId),
    enabled: props.online
  })
  const { refetch } = state
  useEffect(() => props.connection.streams.add({ method: 'learning-job-changed', onEvent: () => void refetch() }), [props.connection, refetch])
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const act = (action: () => Promise<unknown>, fallback: string): void => {
    setBusy(true)
    setFailure(null)
    action()
      .then(() => refetch())
      .catch((error: unknown) => setFailure(failureText(error, fallback)))
      .finally(() => setBusy(false))
  }
  const run = state.data?.latestRun ?? null
  return (
    <Sheet title={t('router.title', 'Learning router')} visible onClose={props.onClose}>
      <AppText variant="caption" tone="muted">
        {t('router.hint', 'Learning replays the routing evidence this project collected and proposes a better routing policy. Change the router’s settings on your Mac.')}
      </AppText>
      {state.isLoading ? <ActivityIndicator accessibilityLabel={t('router.loading', 'Loading the learning router')} /> : null}
      {state.error ? <Notice tone="destructive" text={failureText(state.error, t('router.failed', 'Couldn’t load the learning router.'))} /> : null}
      {state.data && !run ? (
        <Notice text={t('router.none', 'No learning runs yet. Run learning now replays the routing evidence this project has collected; until then the router uses its conservative priors.')} />
      ) : null}
      {run ? (
        <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border }]}>
          <AppText variant="section">{run.duplicate ? t('router.duplicate', 'duplicate · no-op') : run.status}</AppText>
          <AppText tone="muted">{run.report?.reason ?? t('router.queued', 'Learning run queued')}</AppText>
          {runFigures(run).map((figure) => (
            <View key={figure.label} style={styles.figure}>
              <AppText variant="caption" tone="muted" style={styles.label}>
                {figure.label}
              </AppText>
              <AppText variant="caption" style={styles.value}>
                {figure.value}
              </AppText>
            </View>
          ))}
          {run.promotionStatus === 'awaiting_approval' ? (
            <Button
              label={t('router.approve', 'Approve replayed policy')}
              disabled={busy || !props.online}
              onPress={() => act(() => api.approveLearning(run.id), t('router.approveFailed', 'Couldn’t approve the policy.'))}
            />
          ) : null}
          {['recommended', 'awaiting_approval'].includes(run.promotionStatus) ? (
            <Button
              variant="secondary"
              label={t('router.cancel', 'Cancel candidate')}
              disabled={busy || !props.online}
              onPress={() => act(() => api.cancelLearning(run.id), t('router.cancelFailed', 'Couldn’t cancel the candidate.'))}
            />
          ) : null}
        </View>
      ) : null}
      {failure ? <Notice tone="destructive" text={failure} /> : null}
      <Button
        variant="secondary"
        label={t('router.run', 'Run learning now')}
        busy={busy}
        disabled={!props.online || !state.data}
        onPress={() => act(() => api.runLearning(workspaceId), t('router.runFailed', 'Couldn’t start learning.'))}
      />
    </Sheet>
  )
}

const styles = StyleSheet.create({
  card: { gap: space.sm, padding: space.md, borderRadius: radius.lg, borderWidth: StyleSheet.hairlineWidth },
  figure: { flexDirection: 'row', gap: space.md },
  label: { width: 72 },
  value: { flex: 1 }
})
