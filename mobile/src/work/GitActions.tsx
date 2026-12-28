// Commit, Push and Open pull request for one chat, in the desktop's steps.
// Push and the pull request are prepared first: the Mac answers with what it
// will do, and runs it only when the person confirms. A prepared approval is
// used once and never retried.

import {
  commitOutcome,
  commitScope,
  gitActionsHint,
  openPullRequestOutcome,
  prepareOutcome,
  pushOutcome,
  type GitApproval
} from '@bridge/shared'
import { useRef, useState } from 'react'
import { StyleSheet, Switch, TextInput, View } from 'react-native'
import { AppText } from '../components/AppText'
import { Button } from '../components/Button'
import { failureText } from '../components/failure'
import { t } from '../i18n'
import { radius, space, type, useTheme } from '../theme'
import type { MacApi } from '../transport/rpc/methods'

type Step = 'commit' | 'push' | 'pr'

export function GitActions(props: {
  api: MacApi
  sessionId: string
  branch?: string | null | undefined
  dirtyFiles?: number | null | undefined
  turnActive: boolean
  online: boolean
  /** Whether the branch is on its remote at this commit; unknown is undefined. */
  remoteReady?: boolean | undefined
  onRemoteChange?: ((ready: boolean) => void) | undefined
  onChanged: () => void
  /** Only Open pull request, as the Work sheet offers it. */
  onlyPullRequest?: boolean | undefined
}) {
  const { colors } = useTheme()
  const { api, sessionId, branch, dirtyFiles, turnActive, onlyPullRequest = false } = props
  const [step, setStep] = useState<Step>()
  const [approval, setApproval] = useState<GitApproval>()
  const [message, setMessage] = useState('')
  const [title, setTitle] = useState('')
  const [body, setBody] = useState('')
  const [base, setBase] = useState('')
  const [draft, setDraft] = useState(false)
  const [result, setResult] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const lock = useRef(false)
  const blocked = busy || turnActive || !props.online

  const run = async (action: () => Promise<void>): Promise<void> => {
    if (lock.current || turnActive) {
      return
    }
    lock.current = true
    setBusy(true)
    setError('')
    try {
      await action()
    } catch (failure) {
      setError(failureText(failure, t('git.failed', 'The action failed. Try again.')))
    } finally {
      lock.current = false
      setBusy(false)
    }
  }
  const open = (next: Step): void => {
    if (lock.current) {
      return
    }
    setStep(next)
    setApproval(undefined)
    setError('')
  }
  const commit = (): void =>
    void run(async () => {
      const outcome = commitOutcome(await api.commitChanges(sessionId, message))
      if (!outcome.ok) {
        setError(outcome.text)
        return
      }
      setResult(outcome.text)
      props.onRemoteChange?.(false)
      setMessage('')
      setStep(undefined)
      props.onChanged()
    })
  const prepare = (which: 'push' | 'pr'): void =>
    void run(async () => {
      setApproval(undefined)
      const response =
        which === 'push' ? await api.preparePush(sessionId) : await api.prepareOpenPullRequest(sessionId, { title, body, isDraft: draft, base })
      const outcome = prepareOutcome(response)
      if ('error' in outcome) {
        if (which === 'pr' && outcome.remoteGone) {
          props.onRemoteChange?.(false)
        }
        setError(outcome.error)
        return
      }
      setApproval(outcome.approval)
    })
  const confirm = (): void =>
    void run(async () => {
      if (!approval || (step !== 'push' && step !== 'pr')) {
        return
      }
      const token = approval
      setApproval(undefined)
      const outcome =
        step === 'push'
          ? pushOutcome(await api.push(sessionId, token.id))
          : openPullRequestOutcome(await api.openPullRequest(sessionId, token.id, { title, body, isDraft: draft, base: token.base ?? base }))
      if (!outcome.ok) {
        setError(outcome.text)
        return
      }
      setResult(outcome.text)
      if (step === 'push') {
        props.onRemoteChange?.(true)
      }
      setStep(undefined)
      props.onChanged()
    })

  const hint = gitActionsHint({ turnActive, dirtyFiles, onlyPullRequest })
  const input = [type.body, styles.input, { color: colors.foreground, backgroundColor: colors.card, borderColor: colors.border }]
  return (
    <View style={styles.box}>
      <View style={styles.buttons}>
        {onlyPullRequest ? null : (
          <>
            <View style={styles.button}>
              <Button
                variant="secondary"
                label={t('git.commit', 'Commit')}
                disabled={blocked || dirtyFiles == null || dirtyFiles === 0 || !branch}
                onPress={() => open('commit')}
              />
            </View>
            <View style={styles.button}>
              <Button
                variant="secondary"
                label={t('git.push', 'Push')}
                disabled={blocked}
                onPress={() => {
                  open('push')
                  prepare('push')
                }}
              />
            </View>
          </>
        )}
        <View style={styles.button}>
          <Button
            variant="secondary"
            label={t('git.openPullRequest', 'Open pull request')}
            disabled={blocked || props.remoteReady === false}
            onPress={() => open('pr')}
          />
        </View>
      </View>
      {hint ? (
        <AppText variant="caption" tone="muted">
          {t(turnActive ? 'git.turnRunning' : 'git.nothingToCommit', hint)}
        </AppText>
      ) : null}
      {!turnActive && props.remoteReady === false ? (
        <AppText variant="caption" tone="muted">
          {t('git.pushFirst', 'Push first')}
        </AppText>
      ) : null}
      {step === 'commit' ? (
        <View style={styles.form}>
          <AppText variant="caption" tone="muted">
            {commitScope(dirtyFiles, branch)}
          </AppText>
          <TextInput accessibilityLabel={t('git.commitMessage', 'Commit message')} value={message} onChangeText={setMessage} style={input} />
          <Button label={t('git.commitChanges', 'Commit changes')} busy={busy} disabled={blocked || !message.trim()} onPress={commit} />
        </View>
      ) : null}
      {step === 'pr' && !approval ? (
        <View style={styles.form}>
          <TextInput
            accessibilityLabel={t('git.prTitle', 'Pull request title')}
            placeholder={t('git.titlePlaceholder', 'Title')}
            placeholderTextColor={colors.mutedForeground}
            value={title}
            onChangeText={setTitle}
            style={input}
          />
          <TextInput
            accessibilityLabel={t('git.prBody', 'Pull request body')}
            placeholder={t('git.bodyPlaceholder', 'Body')}
            placeholderTextColor={colors.mutedForeground}
            value={body}
            onChangeText={setBody}
            multiline
            style={[input, styles.body]}
          />
          <TextInput
            accessibilityLabel={t('git.base', 'Base branch')}
            placeholder={t('git.basePlaceholder', 'Default branch')}
            placeholderTextColor={colors.mutedForeground}
            autoCapitalize="none"
            autoCorrect={false}
            value={base}
            onChangeText={setBase}
            style={input}
          />
          <View style={styles.toggle}>
            <AppText variant="body" style={styles.fill}>
              {t('git.draft', 'Draft')}
            </AppText>
            <Switch accessibilityLabel={t('git.draft', 'Draft')} value={draft} onValueChange={setDraft} />
          </View>
          <Button
            variant="secondary"
            label={t('git.preparePullRequest', 'Prepare pull request')}
            busy={busy}
            disabled={blocked || !title.trim()}
            onPress={() => prepare('pr')}
          />
        </View>
      ) : null}
      {approval ? (
        <View style={styles.form}>
          <AppText variant="body">{approval.statement}</AppText>
          <Button
            label={step === 'push' ? t('git.confirmPush', 'Confirm push') : t('git.confirmPullRequest', 'Confirm pull request')}
            busy={busy}
            disabled={blocked}
            onPress={confirm}
          />
        </View>
      ) : null}
      {step === 'push' && !approval && error ? (
        <Button variant="secondary" label={t('git.preparePushAgain', 'Prepare push again')} disabled={blocked} onPress={() => prepare('push')} />
      ) : null}
      {error ? (
        <View accessibilityRole="alert">
          <AppText variant="caption" tone="destructive">
            {error}
          </AppText>
        </View>
      ) : null}
      {result ? (
        <View accessibilityLiveRegion="polite">
          <AppText variant="caption" tone="muted">
            {result}
          </AppText>
        </View>
      ) : null}
    </View>
  )
}

const styles = StyleSheet.create({
  box: { gap: space.sm },
  buttons: { flexDirection: 'row', flexWrap: 'wrap', gap: space.sm },
  button: { flexGrow: 1 },
  form: { gap: space.sm },
  input: { borderWidth: StyleSheet.hairlineWidth, borderRadius: radius.md, paddingHorizontal: space.md, paddingVertical: space.sm + 2 },
  body: { minHeight: 88, textAlignVertical: 'top' },
  toggle: { flexDirection: 'row', alignItems: 'center', gap: space.md },
  fill: { flex: 1 }
})
