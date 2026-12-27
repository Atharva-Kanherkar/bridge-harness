// One line above the message box on how this chat's pull requests and
// background work are doing. It opens the Work sheet, where each pull request
// opens its checks and actions; a failing pull request offers "Fix it", which
// drafts a message rather than sending one.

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
import { useState, type ReactNode } from 'react'
import { Pressable, StyleSheet, View } from 'react-native'
import { AppText } from '../../components/AppText'
import { Group } from '../../components/Group'
import { Row } from '../../components/Row'
import { TextButton } from '../../components/TextButton'
import { t } from '../../i18n'
import { radius, space, useTheme, type Palette } from '../../theme'
import type { MacApi } from '../../transport/rpc/methods'
import { PullRequestList } from '../../work/PullRequests'
import { Sheet } from './Sheet'

export function shelfColor(colors: Palette, tone: ShelfTone): string {
  return tone === 'danger'
    ? colors.destructive
    : tone === 'success'
      ? colors.success
      : tone === 'merged'
        ? colors.info
        : colors.mutedForeground
}

/** What a pull request row needs to read and act on GitHub through the Mac. */
export type PullRequestPlace = {
  api: MacApi
  hostId: string
  sessionId: string
  workspaceId: string | undefined
  online: boolean
  refreshing: boolean
  now: number
  onRetry: () => void
  onChanged: () => void
  openPullRequest?: ReactNode | undefined
}

export function WorkShelf(props: {
  prs: readonly SessionPullRequest[]
  tasks: readonly BackgroundTaskView[]
  onFix: (pr: SessionPullRequest) => void
  place: PullRequestPlace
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
        place={props.place}
        focus={lone?.number}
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
  place: PullRequestPlace
  focus: number | undefined
}) {
  return (
    <Sheet title={t('work.title', 'Work')} visible={props.visible} onClose={props.onClose}>
      {props.prs.length > 0 ? (
        <Group plain title={t('work.pullRequests', 'Pull requests')}>
          <PullRequestList {...props.place} prs={props.prs} onFix={props.onFix} focus={props.focus} />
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
