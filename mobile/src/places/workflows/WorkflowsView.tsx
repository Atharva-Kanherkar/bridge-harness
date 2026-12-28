// This Mac's workflows: when each runs next and how its last run went, turn
// one on or off, run it now, and see or stop its recent runs. Writing,
// approving and sharing a workflow stay on the Mac.

import { ACTIVE_RUN_STATUSES, costLine, harnessLabel, nextRunLabel, runAgo, runStamp, runStatusLabel, runTone, shortTrigger } from '@bridge/shared'
import { Stack, useRouter } from 'expo-router'
import { ChevronDown, ChevronRight, Play } from 'lucide-react-native'
import { useCallback, useEffect, useRef, useState } from 'react'
import { Pressable, StyleSheet, Switch, View } from 'react-native'
import { AppText } from '../../components/AppText'
import { Button } from '../../components/Button'
import { failureText } from '../../components/failure'
import { Notice } from '../../components/Notice'
import { Screen } from '../../components/Screen'
import type { Tone } from '../../components/status'
import { TextButton } from '../../components/TextButton'
import { t } from '../../i18n'
import { useNow } from '../../services/hooks'
import { radius, space, useTheme } from '../../theme'
import type { MacApi, Workflow, WorkflowRunRow } from '../../transport/rpc/methods'
import type { HostPlace } from '../HostRoute'
import { useMacRead } from '../read'
import { ReadState } from '../ReadState'

const RUNS_SHOWN = 5
/** While a run is active its list is read this often, as on the desktop. */
export const RUN_POLL_MS = 2_000

const TONE: Record<ReturnType<typeof runTone>, Tone | 'default'> = { ok: 'success', warn: 'warning', bad: 'destructive', idle: 'muted' }

export const requestId = (): string => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`

export function WorkflowsView(props: HostPlace) {
  const { api, online } = props
  const now = useNow(true, 60_000)
  const [open, setOpen] = useState<string | null>(null)
  const workflows = useMacRead(
    useCallback(async () => (await api.workflows()).sort((a, b) => a.name.localeCompare(b.name)), [api]),
    online,
    t('workflows.failed', 'Couldn’t load the workflows on this Mac.')
  )
  const update = (next: Workflow): void => workflows.replace((current) => (current ?? []).map((one) => (one.id === next.id ? next : one)))
  const { reload } = workflows
  const reloadAll = useCallback(() => void reload(), [reload])
  return (
    <Screen>
      <Stack.Screen options={{ title: t('workflows.title', 'Workflows') }} />
      <ReadState read={workflows} online={online} loading={t('workflows.loading', 'Loading workflows')} />
      {workflows.data && workflows.failure ? <Notice tone="destructive" text={workflows.failure} /> : null}
      {workflows.data && !workflows.data.length ? (
        <Notice text={t('workflows.none', 'No workflows yet. Make one in Bridge on your Mac.')} />
      ) : null}
      {workflows.data?.map((workflow) => (
        <WorkflowCard
          key={workflow.id}
          api={api}
          hostId={props.host.hostId}
          workflow={workflow}
          online={online}
          now={now}
          open={open === workflow.id}
          onToggle={() => setOpen((current) => (current === workflow.id ? null : workflow.id))}
          onChanged={update}
          onReload={reloadAll}
        />
      ))}
    </Screen>
  )
}

function WorkflowCard(props: {
  api: MacApi
  hostId: string
  workflow: Workflow
  online: boolean
  now: number
  open: boolean
  onToggle: () => void
  onChanged: (next: Workflow) => void
  onReload: () => void
}) {
  const { colors } = useTheme()
  const { api, workflow, online, now } = props
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const next = nextRunLabel({ ...workflow, nextRunAt: workflow.nextRunAt ?? null }, now)
  const last = workflow.lastRun
  const canChange = workflow.approved && !workflow.readOnly
  const Chevron = props.open ? ChevronDown : ChevronRight

  const act = async (run: () => Promise<void>, failed: string): Promise<void> => {
    setBusy(true)
    setFailure(null)
    try {
      await run()
    } catch (error) {
      setFailure(failureText(error, failed))
    } finally {
      setBusy(false)
    }
  }
  const setEnabled = (enabled: boolean): Promise<void> =>
    act(async () => {
      await api.setWorkflowEnabled(workflow.id, enabled)
      props.onChanged({ ...workflow, enabled })
    }, enabled ? t('workflows.enableFailed', 'Couldn’t turn the workflow on.') : t('workflows.disableFailed', 'Couldn’t turn the workflow off.'))
  const runNow = (): Promise<void> =>
    act(async () => {
      const run = await api.runWorkflow(workflow.id, requestId())
      props.onChanged({ ...workflow, lastRun: run })
    }, t('workflows.runFailed', 'Couldn’t start the workflow.'))

  return (
    <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border }]}>
      <View style={styles.head}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={workflow.name}
          accessibilityHint={props.open ? t('workflows.hideRuns', 'Hides recent runs') : t('workflows.showRuns', 'Shows recent runs')}
          accessibilityState={{ expanded: props.open }}
          onPress={props.onToggle}
          style={styles.title}
        >
          <Chevron size={16} color={colors.mutedForeground} />
          <View style={styles.text}>
            <AppText numberOfLines={1}>{workflow.name}</AppText>
            <AppText variant="caption" tone="muted" numberOfLines={2}>
              {[...new Set([shortTrigger(workflow.trigger), next.label]), harnessLabel(workflow.harness)].join(' · ')}
            </AppText>
          </View>
        </Pressable>
        <Switch
          accessibilityLabel={t('workflows.enabled', '{{name}} on', { name: workflow.name })}
          value={workflow.enabled}
          disabled={!online || busy || !canChange}
          onValueChange={(on) => void setEnabled(on)}
        />
      </View>
      {last ? (
        <AppText variant="caption" tone={TONE[runTone(last.status)]}>
          {t('workflows.lastRun', 'Last run {{status}}, {{ago}}', { status: runStatusLabel(last.status).toLowerCase(), ago: (runAgo(last.createdAt, now) ?? '').toLowerCase() })}
        </AppText>
      ) : null}
      {!workflow.approved ? (
        <AppText variant="caption" tone="warning">
          {t('workflows.approve', 'Approve this workflow on your Mac before it can run.')}
        </AppText>
      ) : workflow.disabledReason ? (
        <AppText variant="caption" tone="muted">
          {workflow.disabledReason}
        </AppText>
      ) : null}
      {failure ? <Notice tone="destructive" text={failure} /> : null}
      {props.open ? <Runs key={last?.id ?? 'none'} api={api} hostId={props.hostId} workflow={workflow} online={online} now={now} onReload={props.onReload} /> : null}
      {props.open && canChange ? (
        <Button icon={Play} label={t('workflows.run', 'Run now')} busy={busy} disabled={!online} onPress={() => void runNow()} />
      ) : null}
    </View>
  )
}

function Runs(props: { api: MacApi; hostId: string; workflow: Workflow; online: boolean; now: number; onReload: () => void }) {
  const router = useRouter()
  const { api, workflow, online, now } = props
  const runs = useMacRead(
    useCallback(() => api.workflowRuns(workflow.id, RUNS_SHOWN), [api, workflow.id]),
    online,
    t('workflows.runsFailed', 'Couldn’t read this workflow’s runs.')
  )
  const [stopping, setStopping] = useState<string | null>(null)
  const anyActive = runs.data?.some((run) => ACTIVE_RUN_STATUSES.includes(run.status)) ?? false
  const { reload } = runs
  const { onReload } = props
  useEffect(() => {
    if (!anyActive || !online) {
      return
    }
    const timer = setInterval(() => void reload(), RUN_POLL_MS)
    return () => clearInterval(timer)
  }, [anyActive, online, reload])
  // A run that ends changes the card's last run, so the list is read again.
  const wasActive = useRef(false)
  useEffect(() => {
    if (wasActive.current && !anyActive) {
      onReload()
    }
    wasActive.current = anyActive
  }, [anyActive, onReload])
  const cost = costLine(workflow.averageRunCostMicrousd, workflow.monthlyCostEstimateMicrousd)
  const stop = async (run: WorkflowRunRow): Promise<void> => {
    setStopping(run.id)
    try {
      await api.cancelWorkflowRun(run.id)
      await runs.reload()
    } finally {
      setStopping(null)
    }
  }
  return (
    <View style={styles.runs}>
      {cost ? (
        <AppText variant="caption" tone="muted">
          {cost}
        </AppText>
      ) : null}
      <ReadState read={runs} online={online} loading={t('workflows.runsLoading', 'Reading runs')} />
      {runs.data && !runs.data.length ? (
        <AppText variant="caption" tone="muted">
          {t('workflows.noRuns', 'No runs yet.')}
        </AppText>
      ) : null}
      {runs.data?.map((run) => {
        const active = ACTIVE_RUN_STATUSES.includes(run.status)
        return (
          <View key={run.id} style={styles.run}>
            <View style={styles.text}>
              <AppText variant="caption" tone={TONE[runTone(run.status)]}>
                {`${runStatusLabel(run.status)}${run.dryRun ? ` · ${t('workflows.dryRun', 'Test run')}` : ''}`}
              </AppText>
              <AppText variant="caption" tone="muted" numberOfLines={2}>
                {[runStamp(run.createdAt, now), run.summary].filter(Boolean).join(' · ')}
              </AppText>
            </View>
            {active ? (
              <TextButton label={t('workflows.stop', 'Stop')} tone="destructive" disabled={!online || stopping !== null} onPress={() => void stop(run)} />
            ) : run.sessionId ? (
              <TextButton
                label={t('workflows.open', 'Open')}
                onPress={() => router.push({ pathname: '/h/[hostId]/chat/[sessionId]', params: { hostId: props.hostId, sessionId: run.sessionId ?? '' } })}
              />
            ) : null}
          </View>
        )
      })}
    </View>
  )
}

const styles = StyleSheet.create({
  card: { borderRadius: radius.lg, borderWidth: StyleSheet.hairlineWidth, padding: space.md, gap: space.sm },
  head: { flexDirection: 'row', alignItems: 'center', gap: space.sm },
  title: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: space.sm },
  text: { flex: 1, gap: 2 },
  runs: { gap: space.sm, paddingTop: space.xs },
  run: { flexDirection: 'row', alignItems: 'center', gap: space.sm }
})
