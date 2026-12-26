// The context lens: each window of the chat, how full it is, what fills it,
// and a way to compact it.

import {
  compactCopy,
  compactionOwnerText,
  compactTokens,
  contextTone,
  fillsUnknown,
  forecastText,
  harnessLabel,
  LENS_TEXT,
  lensSummary,
  percentOf,
  PRESSURE_LABEL,
  roleTitle,
  windowComposition,
  type ContextWindow,
  type ContextWindowReading,
  type ContextWindowsResult
} from '@bridge/shared'
import { useState } from 'react'
import { ActivityIndicator, StyleSheet, View } from 'react-native'
import { AppText } from '../../components/AppText'
import { Button } from '../../components/Button'
import { Group } from '../../components/Group'
import { Row } from '../../components/Row'
import { t } from '../../i18n'
import { radius, space, useTheme } from '../../theme'
import { toneColor } from './ContextRing'
import { Note } from './parts'
import { Sheet } from './Sheet'

export function ContextSheet(props: {
  visible: boolean
  onClose: () => void
  data: ContextWindowsResult | undefined
  /** The Mac does not offer the lens. */
  unavailable: boolean
  loadError?: string | undefined
  onCompact: (sessionId: string) => Promise<void>
}) {
  const windows = props.data?.windows ?? []
  const live = windows.filter((window) => window.current).length
  return (
    <Sheet title={LENS_TEXT.title} visible={props.visible} onClose={props.onClose}>
      <Note text={props.unavailable ? LENS_TEXT.unavailable : LENS_TEXT.description} />
      {props.loadError ? <Note tone="destructive" text={props.loadError} /> : null}
      {!props.unavailable && !props.data && !props.loadError ? (
        <ActivityIndicator accessibilityLabel={t('context.loading', 'Loading context')} />
      ) : null}
      {props.data && windows.length === 0 ? <Note text={LENS_TEXT.empty} /> : null}
      {windows.length > 0 ? <Note text={lensSummary(live, windows.length)} /> : null}
      {windows.map((window) => (
        <WindowCard key={window.sessionId} window={window} onCompact={props.onCompact} />
      ))}
    </Sheet>
  )
}

function WindowCard(props: { window: ContextWindow; onCompact: (sessionId: string) => Promise<void> }) {
  const { window } = props
  const reading = window.current
  const harness = harnessLabel(window.harness)
  const title = window.model ? `${roleTitle(window)} · ${window.model}` : roleTitle(window)
  if (!reading) {
    return (
      <Group title={title}>
        <Row title={LENS_TEXT.noReading} subtitle={window.unavailableReason ?? LENS_TEXT.noReadingBadge} />
      </Group>
    )
  }
  const composition = windowComposition(reading)
  const forecast = forecastText(reading)
  return (
    <>
      <Group title={title} footer={compactionOwnerText(reading.compactionOwner, harness)}>
        <Pressure reading={reading} />
        {forecast ? <Note text={`${forecast.turns}${forecast.rest}`} /> : null}
        <Compact window={window} reading={reading} onCompact={props.onCompact} />
      </Group>
      <Group title={LENS_TEXT.fills}>
        {composition.used.map((segment) => (
          <Row key={segment.name} title={segment.name} trailing={<Figure tokens={segment.tokens} whole={reading.windowTokens} />} />
        ))}
        {composition.unattributed > 0 ? (
          <Row
            title={LENS_TEXT.notAttributed}
            trailing={<Figure tokens={composition.unattributed} whole={reading.windowTokens} />}
          />
        ) : null}
        {composition.used.length === 0 ? <Note text={fillsUnknown(harness)} /> : null}
      </Group>
      {reading.consumers.length > 0 ? (
        <Group title={LENS_TEXT.consumers}>
          {reading.consumers.map((consumer) => (
            <Row
              key={consumer.label}
              title={consumer.label}
              {...(consumer.detail ? { subtitle: consumer.detail } : {})}
              trailing={<Figure tokens={consumer.tokens} whole={reading.windowTokens} />}
            />
          ))}
        </Group>
      ) : null}
    </>
  )
}

function Pressure(props: { reading: ContextWindowReading }) {
  const { colors } = useTheme()
  const { reading } = props
  const tone = contextTone(reading.percent)
  const filled = Math.max(0, Math.min(100, reading.percent))
  return (
    <View
      style={styles.pressure}
      accessible
      accessibilityLabel={t('context.reading', '{{percent}}% used, {{used}} of {{window}} tokens, {{pressure}}', {
        percent: reading.percent,
        used: compactTokens(reading.usedTokens),
        window: compactTokens(reading.windowTokens),
        pressure: PRESSURE_LABEL[tone]
      })}
    >
      <View style={styles.line}>
        <AppText variant="heading" style={{ color: toneColor(colors, tone) }}>
          {`${reading.percent}%`}
        </AppText>
        <AppText variant="caption" tone="muted">
          {t('context.tokens', '{{used}} of {{window}} tokens', {
            used: compactTokens(reading.usedTokens),
            window: compactTokens(reading.windowTokens)
          })}
        </AppText>
        <AppText variant="caption" tone="muted" style={styles.end}>
          {PRESSURE_LABEL[tone]}
        </AppText>
      </View>
      <View style={[styles.track, { backgroundColor: colors.muted }]}>
        <View style={[styles.fill, { width: `${filled}%`, backgroundColor: toneColor(colors, tone) }]} />
      </View>
    </View>
  )
}

function Compact(props: { window: ContextWindow; reading: ContextWindowReading; onCompact: (sessionId: string) => Promise<void> }) {
  const copy = compactCopy(props.window.harness, harnessLabel(props.window.harness), props.reading.compactionOwner)
  const [state, setState] = useState<'idle' | 'busy' | 'sent' | 'failed'>('idle')
  const compact = async (): Promise<void> => {
    setState('busy')
    try {
      await props.onCompact(props.window.sessionId)
      setState('sent')
    } catch {
      setState('failed')
    }
  }
  return (
    <View style={styles.compact}>
      <AppText variant="caption" tone={state === 'failed' ? 'destructive' : 'muted'}>
        {state === 'sent' ? copy.sent : state === 'failed' ? copy.failed : copy.how}
      </AppText>
      <Button variant="secondary" label={copy.label} busy={state === 'busy'} disabled={state === 'sent'} onPress={() => void compact()} />
    </View>
  )
}

function Figure(props: { tokens: number; whole: number }) {
  return (
    <AppText variant="caption" tone="muted">
      {`${compactTokens(props.tokens)} · ${percentOf(props.tokens, props.whole)}`}
    </AppText>
  )
}

const styles = StyleSheet.create({
  pressure: { paddingHorizontal: space.lg, paddingVertical: space.md, gap: space.sm },
  line: { flexDirection: 'row', alignItems: 'baseline', gap: space.sm },
  end: { marginLeft: 'auto' },
  track: { height: 6, borderRadius: radius.sm, overflow: 'hidden' },
  fill: { height: 6 },
  compact: { paddingHorizontal: space.lg, paddingVertical: space.md, gap: space.sm }
})
