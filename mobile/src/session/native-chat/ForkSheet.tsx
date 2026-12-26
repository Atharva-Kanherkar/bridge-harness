// Fork here: a new chat that starts with this one's history up to a message
// and goes on alone. The desktop's Fork dialog, as a sheet.

import { friendlyError } from '@bridge/shared'
import { GitBranch, GitFork, ShieldExclamationPoint } from 'lucide-react-native'
import { useState } from 'react'
import { StyleSheet, TextInput, View } from 'react-native'
import { AppText } from '../../components/AppText'
import { Button } from '../../components/Button'
import { Notice } from '../../components/Notice'
import { Pick } from '../../composer/controls/parts'
import { Sheet } from '../../composer/controls/Sheet'
import { t } from '../../i18n'
import { radius, space, type, useTheme } from '../../theme'
import type { ForkWorktree } from '../../transport/rpc/methods'

export function ForkSheet(props: {
  visible: boolean
  chatName: string
  online: boolean
  /** Resolves when the fork exists; rejects with why it does not. */
  onFork: (title: string | null, worktree: ForkWorktree) => Promise<void>
  onClose: () => void
}) {
  const { colors } = useTheme()
  const [title, setTitle] = useState('')
  const [worktree, setWorktree] = useState<ForkWorktree>('shared')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const close = (): void => {
    if (busy) {
      return
    }
    setTitle('')
    setWorktree('shared')
    setError(null)
    props.onClose()
  }
  const submit = async (): Promise<void> => {
    if (busy) {
      return
    }
    setBusy(true)
    setError(null)
    try {
      await props.onFork(title.trim() || null, worktree)
      setTitle('')
      setWorktree('shared')
    } catch (reason) {
      setError(friendlyError(reason, t('fork.failed', 'Couldn’t fork the chat.')))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Sheet title={t('fork.title', 'Fork here')} visible={props.visible} onClose={close}>
      <View style={styles.group}>
        <AppText variant="caption" tone="muted" numberOfLines={1}>
          {t('fork.subtitle', 'New branch of {{name}} from this message', { name: props.chatName })}
        </AppText>
        <AppText>
          {t(
            'fork.body',
            'The parent chat stays exactly as it is. The fork starts with this conversation’s history up to this message and continues on its own.'
          )}
        </AppText>
      </View>
      <View style={styles.group}>
        <AppText variant="label">{t('fork.titleLabel', 'Fork title')}</AppText>
        <TextInput
          accessibilityLabel={t('fork.titleLabel', 'Fork title')}
          value={title}
          onChangeText={setTitle}
          placeholder={t('fork.placeholder', 'Fork of {{name}}', { name: props.chatName })}
          placeholderTextColor={colors.mutedForeground}
          returnKeyType="done"
          style={[type.body, styles.input, { color: colors.foreground, backgroundColor: colors.card, borderColor: colors.border }]}
        />
      </View>
      <View style={styles.group}>
        <AppText variant="label">{t('fork.where', 'Where the fork works')}</AppText>
        <View accessibilityRole="radiogroup" accessibilityLabel={t('fork.where', 'Where the fork works')}>
          <Pick
            label={t('fork.shared', 'Share the workspace')}
            detail={t('fork.sharedDetail', 'same files as the parent')}
            leading={<GitBranch size={16} color={colors.mutedForeground} />}
            on={worktree === 'shared'}
            onPress={() => setWorktree('shared')}
          />
          <Pick
            label={t('fork.new', 'New worktree and branch')}
            detail={t('fork.newDetail', 'isolated copy of the repo')}
            leading={<GitFork size={16} color={colors.mutedForeground} />}
            on={worktree === 'new'}
            onPress={() => setWorktree('new')}
          />
        </View>
        {worktree === 'shared' ? (
          <View style={styles.hazard}>
            <ShieldExclamationPoint size={14} color={colors.mutedForeground} style={styles.hazardIcon} />
            <AppText variant="caption" tone="muted" style={styles.flex}>
              {t('fork.hazard', 'Two sessions writing the same files — a real hazard when both are live.')}
            </AppText>
          </View>
        ) : (
          <AppText variant="caption" tone="muted">
            {t('fork.newNote', 'A Git worktree on a new bridge/fork/ branch. The parent repo is untouched.')}
          </AppText>
        )}
      </View>
      {error ? <Notice tone="destructive" text={error} /> : null}
      <View style={styles.group}>
        <Button icon={GitFork} label={t('fork.create', 'Create fork')} busy={busy} disabled={!props.online} onPress={() => void submit()} />
        <Button variant="secondary" label={t('fork.cancel', 'Cancel')} disabled={busy} onPress={close} />
      </View>
    </Sheet>
  )
}

const styles = StyleSheet.create({
  group: { gap: space.sm },
  input: { borderWidth: StyleSheet.hairlineWidth, borderRadius: radius.md, paddingHorizontal: space.md, paddingVertical: space.sm + 2 },
  hazard: { flexDirection: 'row', gap: space.sm },
  hazardIcon: { marginTop: 2 },
  flex: { flex: 1 }
})
