// A command the person ran with `!`. It sits on their side of the chat and
// reads like a terminal: the command, then what it printed.

import { shellDuration, shellRunView, type ConversationItem } from '@bridge/shared'
import { SquareTerminal } from 'lucide-react-native'
import { useState } from 'react'
import { ActivityIndicator, ScrollView, StyleSheet, View } from 'react-native'
import { AppText } from '../../components/AppText'
import { TextButton } from '../../components/TextButton'
import { t } from '../../i18n'
import { radius, space, useTheme } from '../../theme'

export function ShellRun(props: { item: ConversationItem; onStop?: ((itemId: string) => Promise<void>) | undefined }) {
  const { colors } = useTheme()
  const run = shellRunView(props.item)
  const [stopping, setStopping] = useState(false)
  const [problem, setProblem] = useState(false)
  const running = run.state === 'running'
  const failed = run.state === 'failed'
  const ended = run.state === 'stopped' || run.state === 'timed-out'
  const { onStop } = props
  const itemId = run.itemId
  const stop = async (): Promise<void> => {
    if (!itemId || !onStop) {
      return
    }
    setStopping(true)
    setProblem(false)
    try {
      await onStop(itemId)
    } catch {
      setProblem(true)
    } finally {
      setStopping(false)
    }
  }
  const output = run.output.replace(/\n$/, '')
  return (
    <View
      accessibilityLabel={t('shell.label', 'Shell command: {{command}}', { command: run.command })}
      style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border }]}
    >
      <View style={styles.header}>
        <SquareTerminal size={16} color={colors.mutedForeground} />
        <AppText variant="mono" numberOfLines={1} style={styles.command}>
          <AppText variant="mono" tone="muted">
            {'$ '}
          </AppText>
          {run.command}
        </AppText>
        {running ? (
          <>
            <ActivityIndicator size="small" accessibilityLabel={t('shell.running', 'Command running')} />
            {onStop && itemId ? (
              <TextButton
                label={t('shell.stop', 'Stop')}
                accessibilityLabel={t('shell.stopCommand', 'Stop command')}
                disabled={stopping}
                onPress={() => void stop()}
              />
            ) : null}
          </>
        ) : (
          <View style={styles.badges}>
            {ended ? (
              <AppText variant="caption" tone="muted">
                {run.state === 'stopped' ? t('shell.stopped', 'Stopped') : t('shell.timedOut', 'Timed out after 10 minutes')}
              </AppText>
            ) : run.exitCode !== undefined ? (
              <AppText variant="caption" tone={failed ? 'destructive' : 'muted'}>
                {t('shell.exit', 'exit {{code}}', { code: run.exitCode })}
              </AppText>
            ) : failed ? (
              <AppText variant="caption" tone="destructive">
                {t('shell.failed', 'Failed')}
              </AppText>
            ) : null}
            {run.durationMs !== undefined ? (
              <AppText variant="caption" tone="muted">
                {shellDuration(run.durationMs)}
              </AppText>
            ) : null}
          </View>
        )}
      </View>
      {problem ? (
        <View accessibilityRole="alert" style={styles.section}>
          <AppText variant="caption" tone="destructive">
            {t('shell.stopFailed', 'Could not stop the command. Try again.')}
          </AppText>
        </View>
      ) : null}
      {output.trim() !== '' ? (
        <ScrollView style={[styles.output, { borderColor: colors.border }]} nestedScrollEnabled>
          {run.truncated ? (
            <AppText variant="caption" tone="muted">
              {t('shell.truncated', 'Earlier output was not kept.')}
            </AppText>
          ) : null}
          <AppText variant="mono" tone={failed ? 'default' : 'muted'} selectable>
            {output}
          </AppText>
        </ScrollView>
      ) : !running ? (
        <View style={[styles.section, styles.rule, { borderColor: colors.border }]}>
          <AppText variant="caption" tone="muted">
            {t('shell.noOutput', 'No output')}
          </AppText>
        </View>
      ) : null}
    </View>
  )
}

const styles = StyleSheet.create({
  card: {
    alignSelf: 'flex-end',
    width: '100%',
    maxWidth: '85%',
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden'
  },
  header: { flexDirection: 'row', alignItems: 'center', gap: space.sm, paddingHorizontal: space.md, paddingVertical: space.sm },
  command: { flex: 1, minWidth: 0 },
  badges: { flexDirection: 'row', alignItems: 'center', gap: space.sm },
  section: { paddingHorizontal: space.md, paddingVertical: space.xs },
  rule: { borderTopWidth: StyleSheet.hairlineWidth },
  output: { maxHeight: 320, borderTopWidth: StyleSheet.hairlineWidth, paddingHorizontal: space.md, paddingVertical: space.sm }
})
