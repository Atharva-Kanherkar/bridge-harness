// The chat's checkout, as the desktop Changes pane reads it: the branch and
// what it is measured against, then what is staged, changed and committed on
// the branch, or only what this chat's turns changed. A file opens its diff.
// While on screen it rereads on the desktop's slow clock; a failed read keeps
// the last good list.

import {
  CHAT_CHANGES_UNAVAILABLE,
  STATUS_LABEL,
  STATUS_LETTER,
  changeSections,
  chatBaseline,
  emptyChanges,
  headLabel,
  refLabel,
  scopeCut,
  scopeOptions,
  scopeSummary,
  type ChangeSection,
  type ChangesScope,
  type SessionChangesResult,
  type SourceControlEntry,
  type SourceControlStatus,
  type WorkspaceFileDiffResult,
  type WorkspaceSourceControlResult
} from '@bridge/shared'
import { ChevronDown, ChevronRight, GitBranch } from 'lucide-react-native'
import { useQuery } from '@tanstack/react-query'
import { useState, type ReactNode } from 'react'
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native'
import { AppText } from '../components/AppText'
import { Button } from '../components/Button'
import { failureText } from '../components/failure'
import { Notice } from '../components/Notice'
import { Pick } from '../composer/controls/parts'
import { t } from '../i18n'
import { DiffText } from '../session/native-chat/ToolCard'
import { mono, radius, space, useTheme, type Palette } from '../theme'
import { hostKeys } from '../query/keys'
import type { MacApi } from '../transport/rpc/methods'
import { DiffCounts } from './TurnChangesCard'

/** How often an on-screen list rereads the checkout, as the desktop pane does. */
export const CHANGES_POLL_MS = 4000

export function statusColor(colors: Palette, status: SourceControlStatus): string {
  switch (status) {
    case 'modified':
      return colors.warning
    case 'added':
    case 'untracked':
      return colors.success
    case 'deleted':
    case 'conflicted':
      return colors.destructive
    default:
      return colors.info
  }
}

type Entry = SourceControlEntry & { patch?: string; patchTruncated?: boolean }

function toggled(set: ReadonlySet<string>, key: string): Set<string> {
  const next = new Set(set)
  if (!next.delete(key)) {
    next.add(key)
  }
  return next
}

export function ChangesView(props: {
  api: MacApi
  hostId: string
  workspaceId: string
  sessionId: string
  online: boolean
  /** On screen: reread on the slow clock. */
  polling: boolean
  /** Drawn under the header: the Git actions. */
  actions?: ReactNode | undefined
}) {
  const { api, hostId, workspaceId, sessionId } = props
  const [scope, setScope] = useState<ChangesScope>('all')
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set())
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set())
  const every = props.polling && props.online ? CHANGES_POLL_MS : false
  const checkout = useQuery({
    queryKey: hostKeys.sourceControl(hostId, workspaceId),
    queryFn: () => api.sourceControl(workspaceId),
    enabled: props.online,
    refetchInterval: every
  })
  const chatQuery = useQuery({
    queryKey: hostKeys.sessionChanges(hostId, sessionId),
    queryFn: () => api.sessionChanges(sessionId),
    enabled: props.online && scope === 'chat',
    refetchInterval: scope === 'chat' ? every : false
  })
  const state: WorkspaceSourceControlResult | undefined = checkout.data
  const chat: SessionChangesResult | undefined = chatQuery.data
  const failed = checkout.error ?? chatQuery.error
  const loadError = failed ? failureText(failed, t('changes.loadFailed', 'Bridge couldn’t read the changes. Try again.')) : undefined
  const reload = (): void => {
    void checkout.refetch()
    if (scope === 'chat') {
      void chatQuery.refetch()
    }
  }

  const notGit = state?.repositoryState === 'not_git'
  const header = (
    <View style={styles.header}>
      {state && !notGit ? <BranchLine state={state} /> : <AppText variant="label">{t('changes.title', 'Changes')}</AppText>}
      {state && !notGit ? (
        <ScopePicker
          state={state}
          scope={scope}
          onPick={(value) => {
            setScope(value)
            setExpanded(new Set())
          }}
        />
      ) : null}
    </View>
  )
  const frame = (body: ReactNode) => (
    <View style={styles.frame}>
      {header}
      {state && !notGit ? props.actions : null}
      {body}
    </View>
  )

  if (loadError && !state) {
    return frame(
      <View style={styles.state}>
        <Notice tone="destructive" text={loadError} />
        <Button variant="secondary" label={t('host.tryAgain', 'Try again')} onPress={reload} />
      </View>
    )
  }
  if (!state) {
    return frame(<ActivityIndicator accessibilityLabel={t('changes.loading', 'Loading changes')} style={styles.state} />)
  }
  if (notGit) {
    return frame(<Notice text={t('changes.notGit', 'This folder is open in Files, but Changes needs a Git repository.')} />)
  }
  if (scope === 'chat') {
    if (!chat) {
      return frame(<ActivityIndicator accessibilityLabel={t('changes.loadingChat', 'Loading this chat’s changes')} style={styles.state} />)
    }
    if (!chat.available) {
      const reason = CHAT_CHANGES_UNAVAILABLE[chat.unavailableReason ?? 'no_turns']
      return frame(
        <View style={styles.state}>
          <AppText variant="label">{reason.title}</AppText>
          <AppText variant="caption" tone="muted">
            {reason.body}
          </AppText>
          <Button variant="secondary" label={t('changes.showAll', 'Show all changes')} onPress={() => setScope('all')} />
        </View>
      )
    }
  }

  const sections = changeSections(state, scope, chat)
  const shown = scopeSummary(state, scope, sections)
  const cut = scopeCut(state, scope)
  const nothing = sections.every((section) => section.entries.length === 0)
  if (nothing) {
    const empty = emptyChanges(scope, state)
    return frame(
      <View style={styles.state} accessibilityLiveRegion="polite">
        <AppText variant="label">{empty.title}</AppText>
        <AppText variant="caption" tone="muted">
          {empty.body}
        </AppText>
      </View>
    )
  }
  const baseline = scope === 'chat' && chat ? chatBaseline(chat) : null
  return frame(
    <View style={styles.list}>
      <View style={styles.totals}>
        <AppText variant="caption" tone="muted">
          {shown.files === 1 ? t('changes.oneFile', '1 file') : t('changes.files', '{{count}} files', { count: `${shown.files}${cut ? '+' : ''}` })}
        </AppText>
        {shown.known && shown.files > 0 ? <DiffCounts additions={shown.additions} deletions={shown.deletions} /> : null}
      </View>
      {loadError ? (
        <AppText variant="caption" tone="destructive">
          {loadError}
        </AppText>
      ) : null}
      {baseline ? (
        <AppText variant="caption" tone="muted">
          {baseline}
        </AppText>
      ) : null}
      {sections.map((section) => (
        <Section
          key={section.id}
          section={section}
          hint={section.id === 'committed' && state.compare ? `vs ${refLabel(state.compare.baseRef)}` : undefined}
          truncated={section.id === 'committed' ? Boolean(state.compare?.entriesTruncated) : section.id !== 'conflicts' && scope !== 'chat' && state.entriesTruncated}
          collapsed={collapsed.has(section.id)}
          onToggle={() => setCollapsed((current) => toggled(current, section.id))}
        >
          {section.entries.map((entry) => {
            const key = `${section.id}:${entry.area}:${entry.path}`
            return (
              <EntryRow
                key={key}
                api={api}
                hostId={hostId}
                workspaceId={workspaceId}
                entry={entry}
                expanded={expanded.has(key)}
                every={every}
                onToggle={() => setExpanded((current) => toggled(current, key))}
              />
            )
          })}
        </Section>
      ))}
    </View>
  )
}

function BranchLine(props: { state: WorkspaceSourceControlResult }) {
  const { colors } = useTheme()
  const { compare } = props.state
  const head = headLabel(props.state)
  const base = compare ? refLabel(compare.baseRef) : undefined
  return (
    <View style={styles.gap}>
      <View accessible accessibilityLabel={base ? `${head} compared with ${base}` : head} style={styles.branch}>
        <GitBranch size={14} color={colors.mutedForeground} />
        <Text style={[mono, styles.head, { color: colors.foreground }]} numberOfLines={1}>
          {head}
        </Text>
        {base && compare ? (
          <>
            <AppText variant="caption" tone="muted">
              →
            </AppText>
            <Text style={[mono, styles.base, { color: colors.mutedForeground }]} numberOfLines={1}>
              {base}
            </Text>
            {compare.ahead > 0 ? <AppText variant="caption" tone="muted">{`↑${compare.ahead}`}</AppText> : null}
            {compare.behind > 0 ? <AppText variant="caption" tone="muted">{`↓${compare.behind}`}</AppText> : null}
          </>
        ) : null}
      </View>
      {!compare && props.state.compareUnavailable ? (
        <AppText variant="caption" tone="muted">
          {props.state.compareUnavailable}
        </AppText>
      ) : null}
    </View>
  )
}

function ScopePicker(props: { state: WorkspaceSourceControlResult; scope: ChangesScope; onPick: (scope: ChangesScope) => void }) {
  const { colors } = useTheme()
  return (
    <View accessibilityRole="radiogroup" accessibilityLabel={t('changes.which', 'Which changes')} style={[styles.scopes, { borderColor: colors.border, backgroundColor: colors.card }]}>
      {scopeOptions(props.state, true).map((option) => (
        <Pick key={option.value} label={option.label} detail={option.hint} on={props.scope === option.value} onPress={() => props.onPick(option.value)} />
      ))}
    </View>
  )
}

function Section(props: {
  section: ChangeSection
  hint: string | undefined
  truncated: boolean
  collapsed: boolean
  onToggle: () => void
  children: ReactNode
}) {
  const { colors } = useTheme()
  const { section } = props
  return (
    <View>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${section.label}, ${section.entries.length}`}
        accessibilityState={{ expanded: !props.collapsed }}
        onPress={props.onToggle}
        style={styles.section}
      >
        <AppText variant="section" tone="muted">
          {section.label}
        </AppText>
        <AppText variant="section" tone="muted">
          {String(section.entries.length)}
        </AppText>
        {props.collapsed ? <ChevronRight size={12} color={colors.mutedForeground} /> : <ChevronDown size={12} color={colors.mutedForeground} />}
        {props.hint ? (
          <Text style={[mono, styles.hint, { color: colors.mutedForeground }]} numberOfLines={1}>
            {props.hint}
          </Text>
        ) : null}
      </Pressable>
      {props.collapsed ? null : (
        <>
          {section.entries.length === 0 ? (
            <AppText variant="caption" tone="muted">
              {t('changes.nothingHere', 'Nothing here.')}
            </AppText>
          ) : null}
          {props.children}
          {props.truncated ? (
            <AppText variant="caption" tone="warning">
              {t('changes.truncated', 'More files changed than this list carries.')}
            </AppText>
          ) : null}
        </>
      )}
    </View>
  )
}

function EntryRow(props: { api: MacApi; hostId: string; workspaceId: string; entry: Entry; expanded: boolean; every: number | false; onToggle: () => void }) {
  const { colors } = useTheme()
  const { entry } = props
  const cut = entry.path.lastIndexOf('/')
  const name = entry.path.slice(cut + 1)
  const dir = cut > 0 ? entry.path.slice(0, cut) : ''
  const tone = statusColor(colors, entry.status)
  const label = `${entry.path}, ${STATUS_LABEL[entry.status].toLowerCase()}${entry.previousPath ? ` from ${entry.previousPath}` : ''}`
  return (
    <View>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityState={{ expanded: props.expanded }}
        onPress={props.onToggle}
        style={({ pressed }) => [styles.entry, { backgroundColor: pressed ? colors.selection : 'transparent' }]}
      >
        <Text style={[mono, styles.letter, { color: tone }]}>{STATUS_LETTER[entry.status]}</Text>
        <View style={styles.name}>
          <Text
            style={[styles.file, { color: colors.foreground }, entry.status === 'deleted' && styles.gone]}
            numberOfLines={1}
          >
            {name}
          </Text>
          {dir ? (
            <AppText variant="caption" tone="muted" numberOfLines={1}>
              {dir}
            </AppText>
          ) : null}
        </View>
        {entry.additions != null && entry.deletions != null && (entry.additions > 0 || entry.deletions > 0) ? (
          <DiffCounts additions={entry.additions} deletions={entry.deletions} />
        ) : null}
      </Pressable>
      {props.expanded ? <EntryDiff api={props.api} hostId={props.hostId} workspaceId={props.workspaceId} entry={entry} every={props.every} /> : null}
    </View>
  )
}

/** The diff under an opened row, read when it opens and again on every reread. */
function EntryDiff(props: { api: MacApi; hostId: string; workspaceId: string; entry: Entry; every: number | false }) {
  const { api, hostId, workspaceId, entry } = props
  const given = entry.patch
  const { path, area, previousPath } = entry
  const read = useQuery({
    queryKey: hostKeys.fileDiff(hostId, workspaceId, area, path, previousPath),
    queryFn: () => api.fileDiff(workspaceId, { path, area, previousPath }),
    enabled: given === undefined,
    refetchInterval: props.every
  })
  const loaded: WorkspaceFileDiffResult | undefined = read.data
  const error = read.error ? failureText(read.error, t('changes.diffFailed', 'Bridge couldn’t read this diff.')) : undefined
  const diff = given !== undefined ? { patch: given, truncated: Boolean(entry.patchTruncated), binary: entry.binary } : loaded
  if (error && !diff) {
    return (
      <AppText variant="caption" tone="destructive">
        {error}
      </AppText>
    )
  }
  if (!diff) {
    return <ActivityIndicator accessibilityLabel={t('changes.loadingDiff', 'Loading diff')} style={styles.diffState} />
  }
  if (diff.binary) {
    return (
      <AppText variant="caption" tone="muted">
        {t('changes.binary', 'Binary file, no diff to show.')}
      </AppText>
    )
  }
  if (!diff.patch.trim()) {
    return (
      <AppText variant="caption" tone="muted">
        {diff.truncated
          ? t('changes.tooLarge', 'This diff is too large to show here. Open the file to read it.')
          : t('changes.noLines', 'No line changes.')}
      </AppText>
    )
  }
  return (
    <View style={styles.diff}>
      <DiffText patch={diff.patch} />
      {diff.truncated ? (
        <AppText variant="caption" tone="warning">
          {t('changes.cut', 'Diff cut at its size limit. Open the file to read the rest.')}
        </AppText>
      ) : null}
    </View>
  )
}

const styles = StyleSheet.create({
  frame: { gap: space.lg },
  header: { gap: space.md },
  gap: { gap: space.xs },
  branch: { flexDirection: 'row', alignItems: 'center', gap: space.sm },
  head: { fontSize: 14, fontWeight: '600', flexShrink: 1 },
  base: { fontSize: 13, flexShrink: 1 },
  scopes: { borderRadius: radius.lg, borderWidth: StyleSheet.hairlineWidth, overflow: 'hidden' },
  state: { gap: space.md, paddingVertical: space.lg },
  list: { gap: space.xs },
  totals: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  section: { flexDirection: 'row', alignItems: 'center', gap: space.sm, minHeight: 40, marginTop: space.sm },
  hint: { flex: 1, textAlign: 'right', fontSize: 12 },
  entry: { flexDirection: 'row', alignItems: 'center', gap: space.sm, minHeight: 48, paddingHorizontal: space.xs, borderRadius: radius.sm },
  letter: { width: 14, fontSize: 13, fontWeight: '700', textAlign: 'center' },
  name: { flex: 1, minWidth: 0 },
  file: { fontSize: 15 },
  gone: { textDecorationLine: 'line-through' },
  diff: { gap: space.xs, paddingBottom: space.sm },
  diffState: { paddingVertical: space.md }
})
