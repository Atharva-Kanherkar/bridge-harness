// Where the chat runs, under the message box: its mode, project, branch and
// whether it has its own worktree. Before the first message it opens a sheet
// to change them; after, it only says what they are.

import {
  AUTO_RUN_UNATTENDED,
  chatLocation,
  CONTEXT_TEXT,
  SESSION_MODE_TEXT,
  type AutoRunTone
} from '@bridge/shared'
import { ChevronDown, FolderGit2 } from 'lucide-react-native'
import { useState } from 'react'
import { ActivityIndicator, Pressable, StyleSheet, View } from 'react-native'
import { AppText } from '../../components/AppText'
import { Group } from '../../components/Group'
import { t } from '../../i18n'
import { radius, space, useTheme } from '../../theme'
import { Note, Pick, Toggle } from './parts'
import { Sheet } from './Sheet'

type Place = { title: string; branch?: string | null } | null

export function ContextStrip(props: {
  workspace: Place
  isolated: boolean
  currentBranch?: string | null | undefined
  /** A started chat: what it runs in is fixed. */
  locked?: { mode: string | null; autoRun: { label: string; tone: AutoRunTone; unattended: boolean } | null }
  onOpen?: () => void
}) {
  const { colors } = useTheme()
  const [why, setWhy] = useState(false)
  const { location } = chatLocation(props.workspace, props.currentBranch)
  const place = props.isolated ? `${location} · ${t('context.isolated', 'Isolated')}` : location
  const mode = SESSION_MODE_TEXT.find((item) => item.id === props.locked?.mode)
  const autoRun = props.locked?.autoRun
  if (props.locked) {
    return (
      <View style={styles.wrap}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t('context.strip', 'Chat context: {{place}}', { place: mode ? `${mode.label}, ${place}` : place })}
          onPress={() => setWhy((shown) => !shown)}
          style={styles.strip}
        >
          {mode ? (
            <View style={[styles.badge, { backgroundColor: colors.muted }]}>
              <AppText variant="caption">{mode.label}</AppText>
            </View>
          ) : null}
          <FolderGit2 size={13} color={colors.mutedForeground} />
          <AppText variant="caption" tone="muted" numberOfLines={1} style={styles.place}>
            {place}
          </AppText>
          {autoRun ? (
            <View style={[styles.badge, { backgroundColor: colors.muted }]}>
              <AppText variant="caption" tone={autoRun.tone === 'error' ? 'destructive' : autoRun.tone === 'success' ? 'success' : 'muted'}>
                {autoRun.label}
              </AppText>
            </View>
          ) : null}
        </Pressable>
        {why ? (
          <AppText variant="caption" tone="muted" style={styles.why}>
            {autoRun?.unattended ? `${AUTO_RUN_UNATTENDED}. ${CONTEXT_TEXT.lockReason}` : CONTEXT_TEXT.lockReason}
          </AppText>
        ) : null}
      </View>
    )
  }
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={t('context.choose', 'Project and branch: {{place}}', {
        place: props.isolated ? `${location}, ${t('context.isolatedLong', 'isolated worktree')}` : location
      })}
      onPress={props.onOpen}
      style={({ pressed }) => [styles.strip, { opacity: pressed ? 0.6 : 1 }]}
    >
      <FolderGit2 size={13} color={colors.mutedForeground} />
      <AppText variant="caption" tone="muted" numberOfLines={1} style={styles.place}>
        {place}
      </AppText>
      <ChevronDown size={12} color={colors.mutedForeground} />
    </Pressable>
  )
}

export type BranchList = { branches: readonly string[]; current: string | null; loading: boolean; error: string | null }

export function PlaceSheet(props: {
  visible: boolean
  onClose: () => void
  projects: readonly { workspaceId: string | null; name: string }[]
  workspaceId: string | null
  onProject: (workspaceId: string | null) => void
  /** Null without a Git project to list branches of. */
  branches: BranchList | null
  shownBranch: string
  onBranch: (branch: string) => void
  worktree: boolean
  worktreeAvailable: boolean
  onWorktree: (on: boolean) => void
}) {
  const branchesShown = props.branches !== null && !props.worktree
  return (
    <Sheet title={t('context.title', 'Project and branch')} visible={props.visible} onClose={props.onClose}>
      <Group title={t('context.project', 'Project')}>
        {props.projects.map((project) => (
          <Pick
            key={project.workspaceId ?? 'none'}
            label={project.name}
            on={project.workspaceId === props.workspaceId}
            onPress={() => props.onProject(project.workspaceId)}
          />
        ))}
      </Group>
      {props.projects.length <= 1 ? <Note text={CONTEXT_TEXT.noProjects} /> : null}
      <Group title={t('context.branch', 'Branch')}>
        {branchesShown && props.branches?.loading ? <ActivityIndicator accessibilityLabel={t('context.loadingBranches', 'Loading branches')} /> : null}
        {branchesShown && props.branches?.error ? <Note tone="destructive" text={props.branches.error} /> : null}
        {branchesShown && props.branches && !props.branches.loading
          ? props.branches.branches.map((branch) => (
              <Pick key={branch} label={branch} on={branch === props.shownBranch} onPress={() => props.onBranch(branch)} />
            ))
          : null}
        {branchesShown && props.branches && !props.branches.loading && props.branches.branches.length === 0 ? (
          <Note text={CONTEXT_TEXT.noBranches} />
        ) : null}
        {branchesShown ? null : (
          <Pick label={props.shownBranch} on disabled onPress={() => {}} />
        )}
        {branchesShown ? null : <Note text={props.worktree ? CONTEXT_TEXT.isolatedHelp : CONTEXT_TEXT.branchNeedsGit} />}
      </Group>
      <Group>
        <Toggle
          label={CONTEXT_TEXT.worktree}
          detail={props.worktreeAvailable ? CONTEXT_TEXT.worktreeHint : CONTEXT_TEXT.worktreeNeedsGit}
          on={props.worktree}
          disabled={!props.worktreeAvailable}
          onChange={props.onWorktree}
        />
      </Group>
    </Sheet>
  )
}

const styles = StyleSheet.create({
  wrap: { gap: space.xs },
  strip: { flexDirection: 'row', alignItems: 'center', gap: space.xs, minHeight: 28, paddingHorizontal: space.xs },
  place: { flexShrink: 1 },
  badge: { paddingHorizontal: space.sm, paddingVertical: 1, borderRadius: radius.sm },
  why: { paddingHorizontal: space.xs }
})
