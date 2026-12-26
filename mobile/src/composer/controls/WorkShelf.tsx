// One line above the message box on how this chat's pull requests and
// background work are doing. It opens the Work sheet; a failing pull request
// offers "Fix it", which drafts a message rather than sending one.

import {
  chatPrStatus,
  formatElapsed,
  orderPullRequests,
  prCounts,
  shelfLabel,
  shelfPhrase,
  taskSummary,
  type BackgroundTaskView,
  type SessionPullRequest,
  type ShelfTone
} from '@bridge/shared'
import { ChevronUp, CloudOff, Eye, GitPullRequest, Loader } from 'lucide-react-native'
import { useState } from 'react'
import { Linking, Pressable, StyleSheet, View } from 'react-native'
import { AppText } from '../../components/AppText'
import { Group } from '../../components/Group'
import { Row } from '../../components/Row'
import { TextButton } from '../../components/TextButton'
import { t } from '../../i18n'
import { radius, space, useTheme, type Palette } from '../../theme'
import { Sheet } from './Sheet'

function shelfColor(colors: Palette, tone: ShelfTone): string {
  return tone === 'danger'
    ? colors.destructive
    : tone === 'success'
      ? colors.success
      : tone === 'merged'
        ? colors.info
        : colors.mutedForeground
}

export function WorkShelf(props: {
  prs: readonly SessionPullRequest[]
  tasks: readonly BackgroundTaskView[]
  onFix: (pr: SessionPullRequest) => void
}) {
  const { colors } = useTheme()
  const [open, setOpen] = useState(false)
  if (props.prs.length === 0 && props.tasks.length === 0) {
    return null
  }
  const ordered = orderPullRequests(props.prs)
  const summary = taskSummary(props.tasks)
  const lone = ordered.length === 1 ? ordered[0] : undefined
  const fixable = lone && lone.state === 'open' && chatPrStatus(lone).phase === 'failing' ? lone : undefined
  const phrase = lone ? shelfPhrase(lone) : null
  return (
    <View style={[styles.shelf, { borderColor: colors.border, backgroundColor: colors.card }]}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={shelfLabel(ordered, summary)}
        onPress={() => setOpen(true)}
        style={({ pressed }) => [styles.open, { opacity: pressed ? 0.6 : 1 }]}
      >
        {lone && phrase ? (
          <View style={styles.part}>
            <GitPullRequest size={13} color={shelfColor(colors, phrase.tone)} />
            <AppText variant="caption">{`#${lone.number}`}</AppText>
            <AppText variant="caption" tone="muted" numberOfLines={1} style={styles.shrink}>
              {lone.title}
            </AppText>
            <AppText variant="caption" style={{ color: shelfColor(colors, phrase.tone) }} numberOfLines={1}>
              {phrase.text}
            </AppText>
            {lone.stale ? <CloudOff size={12} color={colors.mutedForeground} /> : null}
          </View>
        ) : ordered.length > 1 ? (
          <View style={styles.part}>
            <GitPullRequest size={13} color={colors.mutedForeground} />
            <AppText variant="caption">{t('work.prs', '{{count}} pull requests', { count: ordered.length })}</AppText>
            <AppText variant="caption" tone="muted" numberOfLines={1} style={styles.shrink}>
              {prCounts(ordered)
                .map((part) => `${part.count} ${part.label}`)
                .join(' · ')}
            </AppText>
          </View>
        ) : null}
        {summary.kind === 'none' ? null : (
          <View style={[styles.part, ordered.length > 0 && styles.tasksBeside]}>
            {(summary.kind === 'one' ? summary.task.kind : summary.running ? 'running' : 'watching') === 'watching' ? (
              <Eye size={13} color={colors.mutedForeground} />
            ) : (
              <Loader size={13} color={colors.mutedForeground} />
            )}
            <AppText variant="caption" tone="muted" numberOfLines={1} style={styles.shrink}>
              {summary.kind === 'one' ? summary.task.label : summary.text}
            </AppText>
            {(summary.kind === 'one' ? summary.task.elapsedMs : summary.oldestMs) !== undefined ? (
              <AppText variant="caption" tone="muted">
                {formatElapsed((summary.kind === 'one' ? summary.task.elapsedMs : summary.oldestMs) ?? 0)}
              </AppText>
            ) : null}
          </View>
        )}
        <ChevronUp size={13} color={colors.mutedForeground} />
      </Pressable>
      {fixable ? <TextButton label={t('work.fix', 'Fix it')} onPress={() => props.onFix(fixable)} /> : null}
      <WorkSheet
        visible={open}
        onClose={() => setOpen(false)}
        prs={ordered}
        tasks={props.tasks}
        onFix={(pr) => {
          setOpen(false)
          props.onFix(pr)
        }}
      />
    </View>
  )
}

function WorkSheet(props: {
  visible: boolean
  onClose: () => void
  prs: readonly SessionPullRequest[]
  tasks: readonly BackgroundTaskView[]
  onFix: (pr: SessionPullRequest) => void
}) {
  return (
    <Sheet title={t('work.title', 'Work')} visible={props.visible} onClose={props.onClose}>
      {props.prs.length > 0 ? (
        <Group title={t('work.pullRequests', 'Pull requests')}>
          {props.prs.flatMap((pr) => {
            const status = chatPrStatus(pr)
            const rows = [
              <Row
                key={pr.url}
                title={`#${pr.number} ${pr.title}`}
                subtitle={pr.stale ? `${status.summary} · ${t('work.lastKnown', 'last known state')}` : status.summary}
                onPress={() => void Linking.openURL(pr.url)}
              />
            ]
            if (pr.state === 'open' && status.phase === 'failing') {
              rows.push(
                <Row key={`${pr.url}:fix`} title={t('work.fixNamed', 'Fix #{{number}}', { number: pr.number })} onPress={() => props.onFix(pr)} />
              )
            }
            return rows
          })}
        </Group>
      ) : null}
      {props.tasks.length > 0 ? (
        <Group title={t('work.background', 'In the background')}>
          {props.tasks.map((task) => (
            <Row
              key={task.key}
              title={task.label}
              subtitle={[task.kind === 'watching' ? t('work.watching', 'Watching') : t('work.running', 'Running'), task.elapsedMs === undefined ? null : formatElapsed(task.elapsedMs), task.detail]
                .filter(Boolean)
                .join(' · ')}
            />
          ))}
        </Group>
      ) : null}
    </Sheet>
  )
}

const styles = StyleSheet.create({
  shelf: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.sm,
    minHeight: 36,
    paddingRight: space.md,
    borderRadius: radius.lg,
    borderWidth: StyleSheet.hairlineWidth
  },
  open: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: space.md, paddingLeft: space.md, minHeight: 36 },
  part: { flexDirection: 'row', alignItems: 'center', gap: space.xs, flexShrink: 1, minWidth: 0 },
  tasksBeside: { maxWidth: '45%' },
  shrink: { flexShrink: 1 }
})
