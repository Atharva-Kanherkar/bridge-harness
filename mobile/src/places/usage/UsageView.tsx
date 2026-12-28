// What this Mac's agents cost and used, and how much of each plan's limits is
// left, read the way the desktop's Usage screen reads them.

import {
  buildUsageReport,
  costSourceLabel,
  enumeratePeriods,
  formatPercent,
  formatReset,
  formatUsageTokens,
  formatUsd,
  formatWindowLabel,
  harnessLabel,
  makeUsageWindow,
  overviewUsage,
  summaryParams,
  type UsageOverviewSnapshot,
  type UsageReport,
  type UsageWindowDays
} from '@bridge/shared'
import { Stack } from 'expo-router'
import { RefreshCw } from 'lucide-react-native'
import { useCallback, useMemo, useState } from 'react'
import { StyleSheet, View } from 'react-native'
import { AppText } from '../../components/AppText'
import { Group } from '../../components/Group'
import { HeaderButton } from '../../components/HeaderButton'
import { Notice } from '../../components/Notice'
import { Row } from '../../components/Row'
import { Screen } from '../../components/Screen'
import { t } from '../../i18n'
import { radius, space, useTheme } from '../../theme'
import type { HostPlace } from '../HostRoute'
import { useMacRead } from '../read'
import { ReadState } from '../ReadState'
import { Segments } from '../Segments'

const WINDOWS: { value: UsageWindowDays; label: string }[] = [
  { value: 1, label: t('usage.day', '24 hours') },
  { value: 7, label: t('usage.week', '7 days') },
  { value: 30, label: t('usage.month', '30 days') }
]

export function UsageView(props: HostPlace) {
  const { api, online } = props
  const [days, setDays] = useState<UsageWindowDays>(7)
  // A refresh moves the window to now: the last hour or day moves on.
  const [until, setUntil] = useState(() => new Date())
  const window = useMemo(() => makeUsageWindow(days, until), [days, until])
  const periods = useMemo(() => enumeratePeriods(window), [window])
  const summary = useMacRead(
    useCallback(async () => buildUsageReport(await api.usageSummary(summaryParams(window, true)), periods), [api, window, periods]),
    online,
    t('usage.failed', 'Couldn’t read usage on this Mac.')
  )
  const limits = useMacRead(
    useCallback(() => api.providerUsage(), [api]),
    online,
    t('usage.limitsFailed', 'Couldn’t read plan limits on this Mac.')
  )
  const refresh = (): void => {
    setUntil(new Date())
    void limits.reload()
  }
  return (
    <Screen>
      <Stack.Screen
        options={{
          title: t('usage.title', 'Usage'),
          headerRight: () => <HeaderButton icon={RefreshCw} label={t('usage.refresh', 'Refresh')} disabled={!online} onPress={refresh} />
        }}
      />
      <Segments label={t('usage.window', 'Time window')} options={WINDOWS} value={days} onChange={setDays} />
      <ReadState read={summary} online={online} loading={t('usage.loading', 'Reading usage')} />
      {summary.data && summary.failure ? <Notice tone="destructive" text={summary.failure} /> : null}
      {summary.data ? <Report report={summary.data} windowLabel={formatWindowLabel(window)} /> : null}
      <Limits snapshots={limits.data} failure={limits.failure} />
    </Screen>
  )
}

function Report(props: { report: UsageReport; windowLabel: string }) {
  const { report } = props
  const { totals } = report
  return (
    <>
      <View style={styles.totals} accessible accessibilityLabel={`${formatUsd(totals.costMicrousd)}, ${formatUsageTokens(totals.processedTokens)} tokens`}>
        <View style={styles.total}>
          <AppText variant="title">{formatUsd(totals.costMicrousd)}</AppText>
          <AppText variant="caption" tone="muted">
            {costSourceLabel(report.costSource)}
          </AppText>
        </View>
        <View style={styles.total}>
          <AppText variant="title">{formatUsageTokens(totals.processedTokens)}</AppText>
          <AppText variant="caption" tone="muted">
            {t('usage.tokens', 'Tokens')}
          </AppText>
        </View>
      </View>
      <AppText variant="caption" tone="muted">
        {props.windowLabel}
      </AppText>
      <Bars report={report} />
      {report.harnesses.length ? (
        <Group title={t('usage.byAgent', 'By agent')}>
          {report.harnesses.map((harness) => (
            <Row
              key={harness.harness}
              title={harnessLabel(harness.harness)}
              subtitle={t('usage.share', '{{share}} of cost · {{tokens}} tokens', {
                share: formatPercent(harness.costShare),
                tokens: formatUsageTokens(harness.processedTokens)
              })}
              trailing={<AppText>{formatUsd(harness.costMicrousd)}</AppText>}
            />
          ))}
        </Group>
      ) : (
        <AppText tone="muted">{t('usage.none', 'No agent use in this window.')}</AppText>
      )}
      {report.models.length ? (
        <Group title={t('usage.byModel', 'By model')}>
          {report.models.slice(0, 8).map((model) => (
            <Row
              key={`${model.harness}:${model.model}`}
              title={model.model}
              subtitle={`${harnessLabel(model.harness)} · ${formatUsageTokens(model.tokens)}`}
              trailing={<AppText>{formatUsd(model.costMicrousd)}</AppText>}
            />
          ))}
        </Group>
      ) : null}
    </>
  )
}

/** Cost per hour or day, tallest bar the window's most expensive period. */
function Bars(props: { report: UsageReport }) {
  const { colors } = useTheme()
  const { periods } = props.report
  const top = Math.max(...periods.map((period) => period.costMicrousd), 0)
  if (top <= 0) {
    return null
  }
  return (
    <View style={styles.bars} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
      {periods.map((period) => (
        <View key={period.period} style={styles.barSlot}>
          <View style={[styles.bar, { height: `${Math.max(2, (period.costMicrousd / top) * 100)}%`, backgroundColor: colors.foreground }]} />
        </View>
      ))}
    </View>
  )
}

function Limits(props: { snapshots: UsageOverviewSnapshot[] | undefined; failure: string | null }) {
  const readable = (props.snapshots ?? []).flatMap((snapshot) => {
    const usage = overviewUsage(snapshot)
    return usage ? [{ snapshot, usage }] : []
  })
  if (props.failure && !props.snapshots) {
    return <Notice tone="destructive" text={props.failure} />
  }
  if (!readable.length) {
    return null
  }
  return (
    <>
      {readable.map(({ snapshot, usage }) => (
        <Group
          key={`${snapshot.provider}:${snapshot.accountId ?? ''}`}
          title={[harnessLabel(snapshot.provider), snapshot.accountLabel ?? snapshot.plan].filter(Boolean).join(' · ')}
        >
          {usage.windows.map((window) => (
            <Meter key={window.id} label={window.label} percent={window.usedPercent} detail={formatReset(window.resetsInSeconds)} />
          ))}
        </Group>
      ))}
    </>
  )
}

function Meter(props: { label: string; percent: number; detail: string | undefined }) {
  const { colors } = useTheme()
  const used = Math.min(100, Math.max(0, props.percent))
  const tone = used >= 90 ? colors.destructive : used >= 75 ? colors.warning : colors.foreground
  return (
    <View style={styles.meter} accessible accessibilityLabel={t('usage.meter', '{{label}}: {{percent}} used', { label: props.label, percent: `${Math.round(used)}%` })}>
      <View style={styles.meterLine}>
        <AppText>{props.label}</AppText>
        <AppText tone="muted">{t('usage.used', '{{percent}} used', { percent: `${Math.round(used)}%` })}</AppText>
      </View>
      <View style={[styles.track, { backgroundColor: colors.muted }]}>
        <View style={[styles.fill, { width: `${used}%`, backgroundColor: tone }]} />
      </View>
      {props.detail ? (
        <AppText variant="caption" tone="muted">
          {props.detail}
        </AppText>
      ) : null}
    </View>
  )
}

const styles = StyleSheet.create({
  totals: { flexDirection: 'row', gap: space.lg },
  total: { flex: 1, gap: 2 },
  bars: { flexDirection: 'row', alignItems: 'flex-end', height: 72, gap: 2 },
  barSlot: { flex: 1, height: '100%', justifyContent: 'flex-end' },
  bar: { borderRadius: 2, opacity: 0.8 },
  meter: { paddingHorizontal: space.lg, paddingVertical: space.md, gap: space.xs },
  meterLine: { flexDirection: 'row', justifyContent: 'space-between' },
  track: { height: 6, borderRadius: radius.sm, overflow: 'hidden' },
  fill: { height: '100%' }
})
