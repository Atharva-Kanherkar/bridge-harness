// A chat's pull requests, one row each, as the desktop Work pane lists them.
// A row opens its checks, Fix the failing check, the link to GitHub, and what
// the GitHub pane does with one: merge it, mark it ready, re-run its failed
// checks, close or reopen it. Every write says what it will do first.

import {
  BYPASS_BUTTON_LABEL,
  MERGE_BUTTON_LABEL,
  chatPrKey,
  chatPrStatus,
  checkTone,
  defaultMergeSubject,
  freshness,
  initialMergeState,
  mayBypassRules,
  mergeReducer,
  offeredPullRequestActions,
  orderChecks,
  orderPullRequests,
  refusedByBranchRules,
  shelfPhrase,
  type CheckTone,
  type MergeStrategy,
  type PullRequestAction,
  type SessionPullRequest,
  type ShelfTone
} from '@bridge/shared'
import { useQuery } from '@tanstack/react-query'
import { CircleCheck, CircleDashed, CircleDot, CircleMinus, CircleX, CloudOff, GitMerge, GitPullRequest, GitPullRequestClosed, Link2 } from 'lucide-react-native'
import { useEffect, useReducer, useState, type ReactNode } from 'react'
import { Alert, Linking, Pressable, StyleSheet, Switch, Text, TextInput, View } from 'react-native'
import { AppText } from '../components/AppText'
import { Button } from '../components/Button'
import { failureText } from '../components/failure'
import { TextButton } from '../components/TextButton'
import { Pick } from '../composer/controls/parts'
import { t } from '../i18n'
import { hostKeys } from '../query/keys'
import { mono, radius, space, type, useTheme, type Palette } from '../theme'
import type { MacApi } from '../transport/rpc/methods'

const CHECK_LABEL: Record<CheckTone, string> = { failed: 'Failed', running: 'Running', queued: 'Queued', passed: 'Passed', skipped: 'Skipped' }

function CheckIcon(props: { tone: CheckTone }) {
  const { colors } = useTheme()
  const size = 14
  switch (props.tone) {
    case 'failed':
      return <CircleX size={size} color={colors.destructive} />
    case 'running':
      return <CircleDot size={size} color={colors.warning} />
    case 'queued':
      return <CircleDashed size={size} color={colors.mutedForeground} />
    case 'passed':
      return <CircleCheck size={size} color={colors.success} />
    case 'skipped':
      return <CircleMinus size={size} color={colors.mutedForeground} />
  }
}

export function shelfColor(colors: Palette, tone: ShelfTone): string {
  return tone === 'danger'
    ? colors.destructive
    : tone === 'success'
      ? colors.success
      : tone === 'merged'
        ? colors.info
        : colors.mutedForeground
}

function Glyph(props: { pr: SessionPullRequest; colors: Palette }) {
  const { pr, colors } = props
  if (pr.state === 'merged') {
    return <GitMerge size={16} color={colors.info} />
  }
  if (pr.state === 'closed') {
    return <GitPullRequestClosed size={16} color={colors.mutedForeground} />
  }
  if (chatPrStatus(pr).phase === 'failing') {
    return <CircleX size={16} color={colors.destructive} />
  }
  return <GitPullRequest size={16} color={shelfColor(colors, shelfPhrase(pr).tone)} />
}

/** `owner/repo` from a pull request's address, as `gh -R` names it. */
export function repoOf(url: string): string {
  return /github\.com\/([^/]+\/[^/]+)\/pull\//.exec(url)?.[1] ?? url
}

export function PullRequestList(props: {
  api: MacApi
  hostId: string
  sessionId: string
  workspaceId: string | undefined
  prs: readonly SessionPullRequest[]
  online: boolean
  refreshing: boolean
  now: number
  onRetry: () => void
  onChanged: () => void
  onFix?: ((pr: SessionPullRequest) => void) | undefined
  /** Open pull request, when the branch is pushed. */
  openPullRequest?: ReactNode | undefined
  /** The row to open first, by number. */
  focus?: number | undefined
}) {
  const ordered = orderPullRequests(props.prs)
  const [open, setOpen] = useState<string | null>(() => {
    const target = props.focus === undefined ? undefined : ordered.find((pr) => pr.number === props.focus)
    return target ? chatPrKey(target) : null
  })
  return (
    <View style={styles.list}>
      {ordered.map((pr) => {
        const key = chatPrKey(pr)
        return (
          <PullRequestRow
            key={key}
            {...props}
            pr={pr}
            open={open === key}
            onToggle={() => setOpen((current) => (current === key ? null : key))}
          />
        )
      })}
      <View style={styles.footer}>
        <AttachPullRequest
          online={props.online}
          onAttach={async (reference) => {
            const result = await props.api.attachPullRequest(props.sessionId, reference)
            if (!result.attached) {
              throw new Error(result.message)
            }
            props.onChanged()
          }}
        />
        {props.openPullRequest}
      </View>
    </View>
  )
}

function PullRequestRow(props: Parameters<typeof PullRequestList>[0] & { pr: SessionPullRequest; open: boolean; onToggle: () => void }) {
  const { colors } = useTheme()
  const { pr } = props
  const phrase = shelfPhrase(pr)
  return (
    <View style={[styles.card, { borderColor: colors.border, backgroundColor: colors.card }]}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`#${pr.number} ${pr.title}, ${phrase.text}`}
        accessibilityState={{ expanded: props.open }}
        onPress={props.onToggle}
        style={({ pressed }) => [styles.row, { backgroundColor: pressed ? colors.selection : 'transparent' }]}
      >
        <Glyph pr={pr} colors={colors} />
        <View style={styles.rowText}>
          <AppText variant="label" numberOfLines={2}>{`#${pr.number} ${pr.title}`}</AppText>
          <View style={styles.meta}>
            <Text style={[mono, styles.branch, { color: colors.mutedForeground }]} numberOfLines={1}>
              {pr.headSha ? `${pr.headBranch} ${pr.headSha.slice(0, 7)}` : pr.headBranch}
            </Text>
            {pr.stale ? <CloudOff size={12} color={colors.mutedForeground} /> : null}
          </View>
        </View>
        <AppText variant="caption" style={{ color: shelfColor(colors, phrase.tone) }}>
          {phrase.text}
        </AppText>
      </Pressable>
      {props.open ? <PullRequestDetail {...props} /> : null}
    </View>
  )
}

function PullRequestDetail(props: Parameters<typeof PullRequestRow>[0]) {
  const { colors } = useTheme()
  const { pr } = props
  const checks = orderChecks(pr.checkDetails)
  const failing = pr.state === 'open' && chatPrStatus(pr).phase === 'failing'
  return (
    <View style={[styles.detail, { borderColor: colors.border }]}>
      {pr.stale ? (
        <View style={[styles.stale, { borderColor: colors.border }]}>
          <CloudOff size={13} color={colors.mutedForeground} />
          <AppText variant="caption" tone="muted" style={styles.fill}>
            {t('pr.stale', 'GitHub didn’t answer, so this is the last state Bridge saw')}
          </AppText>
          <TextButton label={t('pr.retry', 'Retry')} disabled={props.refreshing} onPress={props.onRetry} />
        </View>
      ) : null}
      {checks.length > 0 ? (
        <View accessibilityLabel={t('pr.checksOn', 'Checks on #{{number}}', { number: pr.number })}>
          {checks.map((check, index) => {
            const tone = checkTone(check)
            return (
              <View key={`${check.workflow}/${check.name}/${index}`} style={styles.check}>
                <View accessible accessibilityLabel={`${check.name}, ${CHECK_LABEL[tone]}`} style={styles.checkName}>
                  <CheckIcon tone={tone} />
                  <AppText variant="body" numberOfLines={1} style={styles.fill}>
                    {check.name}
                  </AppText>
                  <AppText variant="caption" tone="muted" numberOfLines={1}>
                    {tone === 'skipped' ? t('pr.skipped', 'skipped') : check.workflow}
                  </AppText>
                </View>
                {check.logUrl ? (
                  <TextButton
                    label={t('pr.logs', 'Logs')}
                    accessibilityLabel={t('pr.logsFor', 'Logs for {{name}}', { name: check.name })}
                    tone={tone === 'failed' ? 'destructive' : 'default'}
                    onPress={() => void Linking.openURL(check.logUrl)}
                  />
                ) : null}
              </View>
            )
          })}
        </View>
      ) : (
        <AppText variant="caption" tone="muted">
          {pr.state === 'open' ? t('pr.noChecks', 'No checks reported yet.') : t('pr.settled', 'Checks no longer matter on a settled pull request.')}
        </AppText>
      )}
      <View style={styles.buttons}>
        {failing && props.onFix ? <Button label={t('pr.fix', 'Fix the failing check')} onPress={() => props.onFix?.(pr)} /> : null}
        <Button variant="secondary" label={t('pr.github', 'GitHub')} onPress={() => void Linking.openURL(pr.url)} />
      </View>
      <AppText variant="caption" tone="muted">
        {`${pr.stale ? t('pr.lastKnown', 'last known · ') : t('pr.updated', 'updated ')}${freshness(pr.fetchedAt, props.now)}`}
      </AppText>
      {props.workspaceId ? <PullRequestActions {...props} workspaceId={props.workspaceId} /> : null}
    </View>
  )
}

function PullRequestActions(props: Parameters<typeof PullRequestRow>[0] & { workspaceId: string }) {
  const { api, hostId, workspaceId, pr } = props
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null)
  const offered = offeredPullRequestActions({ number: pr.number, state: pr.state, isDraft: pr.isDraft, checks: pr.checkDetails }, repoOf(pr.url))

  const run = (action: PullRequestAction): void => {
    Alert.alert(action.title, action.consequence, [
      { text: t('sheet.cancel', 'Cancel'), style: 'cancel' },
      {
        text: action.confirmLabel,
        style: action.destructive ? 'destructive' : 'default',
        onPress: () => {
          setBusy(true)
          setNotice(null)
          api.githubAct(workspaceId, action.action).then(
            (outcome) => {
              setNotice({ ok: outcome.executed, text: outcome.message })
              if (outcome.executed) {
                props.onChanged()
              }
            },
            (error: unknown) => setNotice({ ok: false, text: failureText(error, t('pr.actFailed', 'GitHub refused the action.')) })
          ).finally(() => setBusy(false))
        }
      }
    ])
  }

  return (
    <View style={styles.actions}>
      {pr.state === 'open' ? <MergeBox api={api} hostId={hostId} workspaceId={workspaceId} pr={pr} online={props.online} onMerged={props.onChanged} /> : null}
      {offered.length > 0 ? (
        <View style={styles.buttons}>
          {offered.map((action) => (
            <Button
              key={action.id}
              variant={action.destructive ? 'destructive' : 'secondary'}
              label={action.label}
              disabled={busy || !props.online}
              onPress={() => run(action)}
            />
          ))}
        </View>
      ) : null}
      {notice ? (
        <View accessibilityLiveRegion="polite">
          <AppText variant="caption" tone={notice.ok ? 'muted' : 'destructive'}>
            {notice.text}
          </AppText>
        </View>
      ) : null}
    </View>
  )
}

const STRATEGIES: readonly MergeStrategy[] = ['squash', 'merge', 'rebase']

/** The desktop merge box's steps: pick a strategy, confirm with its subject, merge once. */
function MergeBox(props: { api: MacApi; hostId: string; workspaceId: string; pr: SessionPullRequest; online: boolean; onMerged: () => void }) {
  const { colors } = useTheme()
  const { api, hostId, workspaceId, pr } = props
  const detail = useQuery({
    queryKey: hostKeys.pullRequest(hostId, workspaceId, pr.number),
    queryFn: () => api.pullRequestDetail(workspaceId, pr.number),
    enabled: props.online
  })
  const config = useQuery({
    queryKey: hostKeys.mergeConfig(hostId, workspaceId),
    queryFn: () => api.mergeConfig(workspaceId),
    enabled: props.online
  })
  const summary = detail.data?.summary
  const [merge, dispatch] = useReducer(mergeReducer, undefined, () => initialMergeState())
  useEffect(() => {
    if (config.data) {
      dispatch({ type: 'config', strategy: config.data.defaultStrategy })
    }
  }, [config.data])

  if (!summary || !config.data) {
    return detail.error || config.error ? (
      <AppText variant="caption" tone="muted">
        {failureText(detail.error ?? config.error, t('pr.mergeUnavailable', 'Couldn’t read how this repository merges.'))}
      </AppText>
    ) : null
  }
  const strategies = STRATEGIES.filter((strategy) => config.data.strategies[strategy])
  const bypass = mayBypassRules(summary, config.data, merge)
  const runMerge = async (): Promise<void> => {
    const admin = bypass && merge.admin
    dispatch({ type: 'merging', admin })
    try {
      const outcome = await api.githubAct(workspaceId, {
        kind: 'merge',
        number: pr.number,
        strategy: merge.strategy,
        subject: merge.strategy === 'rebase' ? null : merge.subject.trim() || null,
        body: null,
        deleteBranch: merge.deleteBranch || null,
        admin: admin || null
      })
      if (!outcome.executed) {
        dispatch({ type: 'fail', message: failureText(outcome.message, t('pr.mergeRefused', 'GitHub refused the merge.')), refusedByRules: !admin && refusedByBranchRules(outcome.message) })
        return
      }
      dispatch({ type: 'succeed' })
      props.onMerged()
    } catch (error) {
      dispatch({ type: 'fail', message: failureText(error, t('pr.mergeFailed', 'Couldn’t merge this pull request.')), refusedByRules: !admin && refusedByBranchRules(String(error)) })
    }
  }

  if (merge.phase === 'merged') {
    return (
      <View accessibilityLiveRegion="polite">
        <AppText variant="label" tone="success">
          {t('pr.merged', 'Merged')}
        </AppText>
      </View>
    )
  }
  if (merge.phase === 'idle') {
    return (
      <Button
        label={MERGE_BUTTON_LABEL[merge.strategy]}
        disabled={!props.online || strategies.length === 0}
        onPress={() => dispatch({ type: 'open', subject: defaultMergeSubject(summary, merge.strategy) })}
      />
    )
  }
  const input = [type.body, styles.input, { color: colors.foreground, backgroundColor: colors.background, borderColor: colors.border }]
  const merging = merge.phase === 'merging'
  return (
    <View style={styles.merge}>
      <View style={[styles.picks, { borderColor: colors.border }]}>
        {strategies.map((strategy) => (
          <Pick
            key={strategy}
            label={MERGE_BUTTON_LABEL[strategy]}
            on={merge.strategy === strategy}
            disabled={merging}
            onPress={() => dispatch({ type: 'pick', strategy, subject: defaultMergeSubject(summary, strategy) })}
          />
        ))}
      </View>
      {merge.strategy === 'rebase' ? null : (
        <TextInput
          accessibilityLabel={t('pr.subject', 'Commit subject')}
          value={merge.subject}
          onChangeText={(subject) => dispatch({ type: 'subject', subject })}
          editable={!merging}
          style={input}
        />
      )}
      <View style={styles.toggle}>
        <AppText variant="body" style={styles.fill}>
          {t('pr.deleteBranch', 'Delete the branch')}
        </AppText>
        <Switch
          accessibilityLabel={t('pr.deleteBranch', 'Delete the branch')}
          value={merge.deleteBranch}
          disabled={merging}
          onValueChange={(value) => dispatch({ type: 'deleteBranch', value })}
        />
      </View>
      {bypass ? (
        <View style={styles.toggle}>
          <AppText variant="body" style={styles.fill}>
            {t('pr.bypass', 'Bypass branch rules')}
          </AppText>
          <Switch
            accessibilityLabel={t('pr.bypass', 'Bypass branch rules')}
            value={merge.admin}
            disabled={merging}
            onValueChange={(value) => dispatch({ type: 'admin', value })}
          />
        </View>
      ) : null}
      {merge.phase === 'failed' && merge.message ? (
        <View accessibilityRole="alert">
          <AppText variant="caption" tone="destructive">
            {merge.message}
          </AppText>
        </View>
      ) : null}
      <Button
        label={
          bypass && merge.admin
            ? BYPASS_BUTTON_LABEL[merge.strategy]
            : merge.phase === 'failed'
              ? t('pr.tryAgain', 'Try again')
              : t('pr.confirmMerge', 'Confirm {{label}}', { label: MERGE_BUTTON_LABEL[merge.strategy] })
        }
        busy={merging}
        disabled={merging || !props.online}
        onPress={() => void runMerge()}
      />
      <TextButton label={t('sheet.cancel', 'Cancel')} disabled={merging} onPress={() => dispatch({ type: 'collapse' })} />
    </View>
  )
}

export function AttachPullRequest(props: { online: boolean; onAttach: (reference: string) => Promise<void> }) {
  const { colors } = useTheme()
  const [open, setOpen] = useState(false)
  const [value, setValue] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  if (!open) {
    return <TextButton label={t('pr.attach', 'Attach a pull request')} disabled={!props.online} onPress={() => setOpen(true)} />
  }
  const submit = (): void => {
    if (!value.trim()) {
      return
    }
    setBusy(true)
    setError(null)
    props.onAttach(value.trim()).then(
      () => {
        setValue('')
        setOpen(false)
      },
      (failure: unknown) => setError(failureText(failure, t('pr.attachFailed', 'Couldn’t attach that pull request.')))
    ).finally(() => setBusy(false))
  }
  return (
    <View style={[styles.attach, { borderColor: colors.border, backgroundColor: colors.card }]}>
      <View style={styles.toggle}>
        <Link2 size={14} color={colors.mutedForeground} />
        <TextInput
          accessibilityLabel={t('pr.reference', 'Pull request URL or number')}
          placeholder="github.com/owner/repo/pull/123 or #123"
          placeholderTextColor={colors.mutedForeground}
          autoFocus
          autoCapitalize="none"
          autoCorrect={false}
          value={value}
          onChangeText={setValue}
          onSubmitEditing={submit}
          editable={!busy}
          style={[type.body, styles.fill, { color: colors.foreground }]}
        />
      </View>
      <View style={styles.buttons}>
        <Button label={t('pr.attachButton', 'Attach')} busy={busy} disabled={busy || !value.trim() || !props.online} onPress={submit} />
        <TextButton
          label={t('sheet.cancel', 'Cancel')}
          onPress={() => {
            setOpen(false)
            setError(null)
          }}
        />
      </View>
      {error ? (
        <View accessibilityRole="alert">
          <AppText variant="caption" tone="destructive">
            {error}
          </AppText>
        </View>
      ) : null}
    </View>
  )
}

const styles = StyleSheet.create({
  list: { gap: space.sm },
  card: { borderRadius: radius.lg, borderWidth: StyleSheet.hairlineWidth, overflow: 'hidden' },
  row: { flexDirection: 'row', alignItems: 'center', gap: space.md, paddingHorizontal: space.md, paddingVertical: space.md, minHeight: 56 },
  rowText: { flex: 1, gap: 2 },
  meta: { flexDirection: 'row', alignItems: 'center', gap: space.xs },
  branch: { fontSize: 12, flexShrink: 1 },
  detail: { gap: space.md, padding: space.md, borderTopWidth: StyleSheet.hairlineWidth },
  stale: { flexDirection: 'row', alignItems: 'center', gap: space.sm, borderWidth: StyleSheet.hairlineWidth, borderRadius: radius.md, padding: space.sm },
  check: { flexDirection: 'row', alignItems: 'center', gap: space.sm, minHeight: 40 },
  checkName: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: space.sm },
  buttons: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: space.sm },
  actions: { gap: space.md },
  merge: { gap: space.sm },
  picks: { borderRadius: radius.md, borderWidth: StyleSheet.hairlineWidth, overflow: 'hidden' },
  input: { borderWidth: StyleSheet.hairlineWidth, borderRadius: radius.md, paddingHorizontal: space.md, paddingVertical: space.sm + 2 },
  toggle: { flexDirection: 'row', alignItems: 'center', gap: space.md },
  footer: { gap: space.sm, alignItems: 'flex-start' },
  attach: { alignSelf: 'stretch', gap: space.sm, borderWidth: StyleSheet.hairlineWidth, borderRadius: radius.md, padding: space.md },
  fill: { flex: 1 }
})
